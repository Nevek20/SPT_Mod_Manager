import { MOD_SOURCES, getSourceByKey } from "./sources";
import { app, BrowserWindow, ipcMain, dialog, shell, Menu, session, clipboard, net, screen } from "electron";
import { parseWindowLayout, snapshotFromNormalBounds } from "./windowLayout";
import { setHttpFetch, httpFetch } from "./http";
import { testConnections, resumoTexto } from "./connection";
import { installAddonFromArchive, uninstallAddon, listInstalledAddons } from "./addons";
import path from "path";
import os from "os";
import fs from "fs";
import { iniciarExecutavel, estaRodando } from "./launch";
import { checkInstallation, repairProblem, listQuarantine, restoreQuarantine, emptyQuarantine } from "./health";
import { listProfiles, createProfile, renameProfile, deleteProfile, switchProfile, exportProfile, importProfile, storedActiveProfile } from "./profiles";
import {
  previewTransfer,
  startTransfer,
  listPending,
  recheckPending,
  removePending,
  linkPendingItem,
  deletePendingForProfile,
  setPendingStatus,
  suggestPortsForPending,
  copyConfigs,
  copySavesFrom,
  applyKeybinds,
  detectVersions,
  mesmoMajorMinor,
  type PendingItem,
  type PreviewRow
} from "./transfer";
import Store from "electron-store";
import {
  resolveSptInstance,
  hasServerExe,
  scanMods,
  installModFromArchive,
  toggleMod,
  uninstallMod,
  setModAlias,
  resolveModPath,
  detectConflicts,
  detectSptVersion,
  detectSptSemver,
  setModSource,
  getModSource,
  pingModSourceDetailed,
  compatibilidadeComSpt,
  escolhaAindaVale,
  checkForgeUpdates,
  getForgeSptVersions,
  searchForgeMods,
  getForgeCategories,
  criarTarefaDeDownload,
  fetchAddonsForMods,
  browseAddons,
  limparDownloadsInterrompidos,
  configureInstaller,
  findForgeDownloadForName,
  fetchModDependencies,
  fetchModDependenciesBatch,
  resolveForgeModPageUrl,
  type ForgeSort,
  findPreviousInstall,
  findForgeDownloadsForNames,
  checkAppUpdate,
  finalizeUnrecognizedInstall,
  discardPendingInstall,
  fetchModCategories,
  fetchModChangelog,
  loadCustomCategories,
  saveCustomCategories,
  configureDownloadCache,
  configurarVersaoSptParaBuilds,
  getDownloadCache,
  sevenZipAvailable,
  findSptExecutable,
  setManualForgeMatch,
  clearManualForgeMatch,
  setManualVersion,
  fetchModFika,
  resolveVersionDownloadLink,
  parseForgeModReference,
  resolverReferenciaForge,
  SEVEN_ZIP_MISSING_MESSAGE
} from "./modManager";
import { CACHE_DEFAULT_GB, CACHE_LIMIT_OPTIONS_GB, GB } from "./downloadCache";
import { DownloadQueue, MAX_DOWNLOADS_OPTIONS } from "./downloadQueue";
import { instalarSeparado, finalizarSeparado, instalandoAgora, esperarInstalacoes } from "./installRunner";
import { InstanceConfig, ModInfo } from "./types";

const store = new Store<InstanceConfig>({
  defaults: {
    sptPath: null,
    serverRoot: null,
    sptVersionOverride: null,
    sptVersionOverrideFor: null,
    forgeStatusCache: null,
    forgeCheckedAt: null,
    forgeCacheKey: null,
    modSourceKey: null,
    downloadCacheGB: CACHE_DEFAULT_GB,
    maxDownloads: 1,
    hardwareAcceleration: true,
    gpuAutoDisabled: false,
    windowLayout: null
  }
});

function maxDownloads(): number {
  const v = store.get("maxDownloads");
  return (MAX_DOWNLOADS_OPTIONS as readonly number[]).includes(v) ? v : 1;
}

function limiteCacheGB(): number {
  const v = store.get("downloadCacheGB");
  return (CACHE_LIMIT_OPTIONS_GB as readonly number[]).includes(v) ? v : CACHE_DEFAULT_GB;
}

// Cache dos downloads na pasta de dados do app, não na do SPT: vale pra todas as
// instâncias e sobrevive a reinstalar o SPT.
configureDownloadCache(path.join(app.getPath("userData"), "download-cache"), limiteCacheGB() * GB);

// Aceleração de hardware. Janela PRETA no Electron costuma ser a placa de vídeo
// (driver, overlay, placa híbrida de notebook): o processo de GPU cai e nada mais
// é desenhado. Foi um dos relatos do ronpo. Desligada, o Chromium desenha pelo
// processador: um pouco mais lento, mas aparece. Tem que ser antes do app ficar
// pronto, então vale a partir da próxima abertura.
const aceleracaoNaAbertura = store.get("hardwareAcceleration") !== false;
if (!aceleracaoNaAbertura) app.disableHardwareAcceleration();

// O processo da placa de vídeo caiu: desliga a aceleração e reabre uma vez. Sem
// isso a janela fica preta e reinstalar não adianta, porque a causa é o driver.
app.on("child-process-gone", (_evento, detalhes) => {
  if (detalhes.type !== "GPU" || detalhes.reason === "clean-exit") return;
  if (store.get("hardwareAcceleration") === false) return; // já desligada: não entra em loop
  if (instalandoAgora()) return; // não interrompe uma instalação; vale na próxima abertura
  store.set("hardwareAcceleration", false);
  store.set("gpuAutoDisabled", true);
  app.relaunch();
  app.exit(0);
});

// Rolagem suave da rodinha, SEMPRE ligada. O Chromium tem isso pronto, mas o
// Electron no Windows rola "aos trancos" sem o switch, que só vale se for ligado
// antes do app ficar pronto. Não depende da opção de Animações: rolagem lisa é
// conforto de leitura, não enfeite (a tentativa de fazer a rolagem em JS ficou
// pior que a nativa e foi descartada).
app.commandLine.appendSwitch("enable-smooth-scrolling");

// Rede pela pilha do Chromium (proxy do sistema, VPN, certificados do Windows),
// a mesma do navegador. Ver http.ts. O net.fetch só existe com o app pronto;
// qualquer pedido feito antes disso espera.
setHttpFetch(async (url, init) => {
  if (!app.isReady()) await app.whenReady();
  return net.fetch(url, init as RequestInit);
});

// Aplica a fonte salva antes de qualquer chamada de rede. Sem isto o app usaria
// o padrão até a primeira troca, ignorando a escolha do usuário na sessão toda.
setModSource(store.get("modSourceKey"));

// A detecção lê o executável do servidor, e a versão é perguntada a cada
// resposta da API: guarda o resultado por alguns segundos.
let versaoSptMemo: { chave: string; valor: string | undefined; quando: number } | null = null;
function versaoInstalada(): string | undefined {
  const chave = store.get("sptPath");
  if (!chave) return undefined;
  if (versaoSptMemo && versaoSptMemo.chave === chave && Date.now() - versaoSptMemo.quando < 30_000) return versaoSptMemo.valor;
  const valor = detectSptSemver(chave, getServerRoot() ?? undefined);
  versaoSptMemo = { chave, valor, quando: Date.now() };
  return valor;
}

/** A versão escolhida à mão. Descarta a escolha que ficou de um SPT que não está mais na pasta. */
function versaoEscolhida(): string | null {
  const escolhida = store.get("sptVersionOverride");
  if (!escolhida || escolhaAindaVale(escolhida, store.get("sptVersionOverrideFor"), versaoInstalada())) return escolhida;
  escolherVersao(null);
  return null;
}

function escolherVersao(versao: string | null) {
  const instalada = versaoInstalada();
  // Escolher a própria versão instalada não é uma escolha: segue a detecção.
  const escolha = versao && versao !== instalada ? versao : null;
  store.set("sptVersionOverride", escolha);
  store.set("sptVersionOverrideFor", escolha ? instalada ?? null : null);
}

/** Versão do SPT que o app usa pra tudo: a escolhida, senão a instalada. */
function versaoDoSpt(): string | undefined {
  return versaoEscolhida() ?? versaoInstalada();
}

/** "Tem atualização" depende da instância e da versão do SPT em que foi perguntado. */
function chaveDasAtualizacoes(): string {
  return `${store.get("sptPath")}|${versaoDoSpt()}`;
}

// Builds por versão do SPT (ver modManager.ts, aplicarBuilds): toda resposta da
// fonte escolhe o arquivo da versão do SPT desta instância.
configurarVersaoSptParaBuilds(versaoDoSpt);

// sptPath (armazenado) é sempre a raiz de CLIENT. serverRoot é igual a sptPath na
// grande maioria das instâncias; só é diferente quando a instalação é "dividida" (o
// instalador da SPT 4.x pode criar uma subpasta separada pro server). O fallback aqui
// cobre configs salvas antes dessa mudança, onde serverRoot nunca foi definido.
function getServerRoot(): string | null {
  const sptPath = store.get("sptPath");
  if (!sptPath) return null;
  const stored = store.get("serverRoot") || sptPath;

  // Auto-conserto: quem configurou a instância antes de a gente entender o layout do
  // SPT 4.1 (pasta SPT_Runtime) ficou com uma raiz de servidor errada salva — e uma
  // instalação errada cria <raiz>/user/mods, que fazia a detecção antiga confirmar o
  // erro pra sempre. Se o que está salvo não tem o executável do servidor e a detecção
  // acha um lugar melhor, corrige sozinho.
  //
  // A checagem barata vem primeiro de propósito: getServerRoot() roda em toda chamada de
  // IPC (scan, conflitos, install, toggle, uninstall, export...), e resolveSptInstance
  // faz readdir + um monte de existsSync de forma síncrona na main process. No caminho
  // normal — raiz salva correta — isso aqui custa um existsSync e para.
  if (hasServerExe(stored)) return stored;

  const better = resolveSptInstance(sptPath)?.instance.serverRoot;
  if (better && better !== stored && hasServerExe(better)) {
    store.set("serverRoot", better);
    return better;
  }
  return stored;
}

let mainWindow: BrowserWindow | null = null;

// Fila de downloads: um (ou o que a pessoa escolher) baixando por vez, e
// instalação sempre uma de cada vez. Cada mudança vai pra interface.
const filaDownloads = new DownloadQueue(maxDownloads(), (snapshot) => {
  mainWindow?.webContents.send("download-queue", snapshot);
});

// A instalação roda num processo separado: a janela não trava com mod grande.
configureInstaller(instalarSeparado);

// Fechou com algo pausado ou baixando: o pedaço não fica jogado na pasta do SPT.
app.on("will-quit", () => filaDownloads.shutdown());

// Fechar no meio de uma instalação deixaria o mod pela metade. Antes isso não
// acontecia porque a janela ficava travada até acabar; agora o app espera.
let saindo = false;
app.on("before-quit", (evento) => {
  if (saindo || !instalandoAgora()) return;
  evento.preventDefault();
  saindo = true;
  void esperarInstalacoes().then(() => app.quit());
});
{
  const sptInicial = store.get("sptPath");
  if (sptInicial) limparDownloadsInterrompidos(sptInicial);
}

function layoutDaTela(win?: BrowserWindow | null, htmlCheio = false) {
  if (!win || win.isDestroyed()) return;
  store.set(
    "windowLayout",
    snapshotFromNormalBounds(win.getNormalBounds(), {
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen() || htmlCheio
    })
  );
}

function createWindow() {
  const bruto = store.get("windowLayout");
  const palpite = parseWindowLayout(bruto);
  const area =
    palpite.x !== undefined && palpite.y !== undefined
      ? screen.getDisplayMatching({ x: palpite.x, y: palpite.y, width: palpite.width, height: palpite.height }).workArea
      : undefined;
  const layout = parseWindowLayout(bruto, area);
  mainWindow = new BrowserWindow({
    ...(layout.x !== undefined && layout.y !== undefined ? { x: layout.x, y: layout.y } : {}),
    width: layout.width,
    height: layout.height,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  if (layout.maximized) mainWindow.maximize();
  if (layout.fullscreen) mainWindow.setFullScreen(true);
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  let htmlCheio = false;
  let layoutTimer: ReturnType<typeof setTimeout> | undefined;
  const adiar = () => {
    clearTimeout(layoutTimer);
    layoutTimer = setTimeout(() => layoutDaTela(mainWindow, htmlCheio), 250);
  };
  mainWindow.on("resize", adiar);
  mainWindow.on("move", adiar);
  mainWindow.on("maximize", adiar);
  mainWindow.on("unmaximize", adiar);
  mainWindow.on("enter-full-screen", adiar);
  mainWindow.on("leave-full-screen", adiar);
  mainWindow.webContents.on("enter-html-full-screen", () => {
    htmlCheio = true;
    adiar();
  });
  mainWindow.webContents.on("leave-html-full-screen", () => {
    htmlCheio = false;
    adiar();
  });
  mainWindow.on("close", () => {
    clearTimeout(layoutTimer);
    layoutDaTela(mainWindow, htmlCheio);
  });

  // A interface caiu (falta de memória, travou): recarrega em vez de deixar a
  // janela vazia. Mais de duas quedas num minuto é problema que recarregar não
  // resolve; aí explica em vez de ficar num laço.
  const quedas: number[] = [];
  mainWindow.webContents.on("render-process-gone", (_evento, detalhes) => {
    if (detalhes.reason === "clean-exit") return;
    const agora = Date.now();
    while (quedas.length && agora - quedas[0] > 60_000) quedas.shift();
    quedas.push(agora);
    if (quedas.length <= 2) {
      mainWindow?.reload();
      return;
    }
    void dialog.showMessageBox({
      type: "error",
      title: "SPT Mod Manager",
      message: "The SPT Mod Manager window keeps crashing.",
      detail: `Reason: ${detalhes.reason} (code ${detalhes.exitCode}). If the window is black, turn off hardware acceleration in Settings, or start the app once with the --disable-gpu option.`
    });
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  // O Menu.setApplicationMenu(null) lá embaixo tira a barra de menu, e junto
  // vai o atalho do DevTools — não era intencional, é efeito colateral. Aqui ele
  // volta, mas só fora do app empacotado: em desenvolvimento o console é a
  // única forma de ver erro de política de conteúdo, requisição bloqueada e
  // afins, que não aparecem em lugar nenhum da interface.
  if (!app.isPackaged) {
    mainWindow.webContents.on("before-input-event", (event, input) => {
      const abrir =
        input.key === "F12" ||
        (input.control && input.shift && input.key.toLowerCase() === "i");
      if (!abrir) return;
      mainWindow?.webContents.toggleDevTools();
      event.preventDefault();
    });
  }
}

/**
 * As miniaturas do catálogo ficam num domínio de arquivos protegido contra
 * hotlink pelo Cloudflare: sem o cabeçalho Referer apontando pro site, o
 * servidor responde 403. Medido com curl — com o cabeçalho vem 200 e a imagem,
 * sem ele vem 403 e o texto "Nope".
 *
 * A página do app é local, então o navegador não manda referência nenhuma (a
 * resposta do próprio 403 traz Referrer-Policy: same-origin), e TODAS as
 * miniaturas falhavam. Parecia intermitente só por causa do cache: o que já
 * tinha sido baixado continuava aparecendo.
 *
 * O cabeçalho é acrescentado só nos pedidos pro domínio de arquivos da fonte, e
 * só pra imagem. Não é disfarce: o app está buscando exatamente o que o site
 * mostra, e a proteção existe pra impedir que outro site consuma a banda deles.
 */
function ajustarRefererDasImagens() {
  const dominios = MOD_SOURCES.map((src) => {
    try {
      return new URL(src.siteUrl).origin;
    } catch {
      return null;
    }
  }).filter((o): o is string => o !== null);

  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ["https://files.sp-mod.com/*", "https://*.sp-mod.com/*"] },
    (details, callback) => {
      if (details.resourceType !== "image") return callback({ requestHeaders: details.requestHeaders });
      // Usa a origem da fonte que casa com o pedido; na dúvida, a primeira.
      const alvo = dominios.find((o) => details.url.includes(new URL(o).hostname.replace(/^files\./, ""))) ?? dominios[0];
      callback({ requestHeaders: { ...details.requestHeaders, Referer: `${alvo}/`, Origin: alvo } });
    }
  );
}

/**
 * Rodando de dentro de um .zip/.rar sem extrair? O WinRAR e o Explorer extraem
 * só o .exe pra uma pasta temporária, e tudo que mora ao lado dele (o 7za.exe em
 * resources\app.asar.unpacked, por exemplo) fica pra trás. O app até abre, mas
 * a primeira instalação de .7z falha com "spawn ...7za.exe ENOENT". Melhor avisar
 * logo na abertura, com a solução, do que deixar a pessoa descobrir no erro.
 */
function avisarSeRodandoDeDentroDoArquivo() {
  if (!app.isPackaged || process.platform !== "win32") return;
  const exe = process.execPath;
  const pastaTemporaria = /[\\/]Temp[\\/](Rar\$|7z|Temp\d+_|wz)/i.test(exe);
  if (!pastaTemporaria && sevenZipAvailable()) return;
  dialog.showMessageBoxSync({
    type: "warning",
    title: "SPT Mod Manager",
    message: pastaTemporaria
      ? "SPT Mod Manager is running from inside a .zip/.rar archive."
      : "Some of SPT Mod Manager's files are missing.",
    detail: `${SEVEN_ZIP_MISSING_MESSAGE}\n\n${exe}`
  });
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  avisarSeRodandoDeDentroDoArquivo();
  ajustarRefererDasImagens();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// --- IPC: configuração da instância ---
ipcMain.handle("get-spt-path", () => {
  const path = store.get("sptPath");
  if (!path) return null;
  const serverRoot = getServerRoot()!;
  return { path, serverRoot, split: serverRoot !== path };
});

ipcMain.handle("open-mod-hub", () => {
  shell.openExternal(getModSource().siteUrl);
});

ipcMain.handle("select-spt-folder", async () => {
  const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
  if (result.canceled || result.filePaths.length === 0) return { success: false };

  const chosen = result.filePaths[0];
  const resolved = resolveSptInstance(chosen);
  if (!resolved) {
    return {
      success: false,
      message: "Couldn't find an SPT instance in that folder or its direct subfolders. Select the folder that has SPT.Server.exe."
    };
  }
  store.set("sptPath", resolved.instance.clientRoot);
  store.set("serverRoot", resolved.instance.serverRoot);
  // Pasta escolhida de novo: a versão guardada era da anterior, e a detecção
  // desta tem que ser lida agora, não a de alguns segundos atrás.
  versaoSptMemo = null;
  escolherVersao(null);
  return {
    success: true,
    path: resolved.instance.clientRoot,
    serverRoot: resolved.instance.serverRoot,
    split: resolved.instance.split,
    message: resolved.autoDetected
      ? resolved.instance.split
        ? `Split instance detected: client at "${resolved.instance.clientRoot}", server at "${resolved.instance.serverRoot}".`
        : `Instance found automatically at: ${resolved.instance.clientRoot}`
      : undefined
  };
});

// --- IPC: mods ---
ipcMain.handle("scan-mods", () => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return [];
  // A compatibilidade é calculada aqui (e não no scan) porque depende da versão do SPT
  // ESCOLHIDA pelo usuário, que o backend só conhece pelo store. Fazer aqui evita
  // duplicar a lógica de comparação de versão no processo de interface.
  const instanceVersion = versaoDoSpt();
  return scanMods(sptPath, getServerRoot()!).map((mod) => ({
    ...mod,
    ...compatibilidadeComSpt(mod, instanceVersion)
  }));
});

ipcMain.handle("fetch-mod-categories", async (_event, ids: number[]) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || !Array.isArray(ids)) return {};
  return fetchModCategories(sptPath, ids.filter((id) => typeof id === "number"));
});

ipcMain.handle("fetch-mod-changelog", async (_event, modId: unknown, atual: unknown, alvo: unknown) => {
  // Tudo vem do renderer: id inteiro positivo e versões como texto curto.
  const versao = (v: unknown) => (typeof v === "string" && v.length <= 64 ? v : undefined);
  if (typeof modId !== "number" || !Number.isInteger(modId) || modId <= 0) {
    return { success: false, message: "Invalid mod id." };
  }
  try {
    return { success: true, result: await fetchModChangelog(modId, versao(atual), versao(alvo)) };
  } catch (err) {
    return { success: false, message: `Couldn't load the changelog: ${err instanceof Error ? err.message : String(err)}` };
  }
});

ipcMain.handle("get-custom-categories", () => {
  const sptPath = store.get("sptPath");
  return sptPath ? loadCustomCategories(sptPath) : { categories: [], assign: {} };
});

ipcMain.handle("save-custom-categories", (_event, custom: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { categories: [], assign: {} };
  return saveCustomCategories(sptPath, custom);
});

ipcMain.handle("get-spt-version", () => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return undefined;
  return detectSptVersion(sptPath);
});

ipcMain.handle("detect-conflicts", () => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { clientFileConflicts: [], duplicateServerNames: [] };
  return detectConflicts(sptPath, getServerRoot()!);
});

ipcMain.handle("get-spt-semver", () => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return undefined;
  // A raiz do servidor é onde mora o SPT.Server.exe, e no layout do 4.1 ela é
  // uma subpasta (SPT_Runtime) — passar só sptPath não acharia o executável.
  return detectSptSemver(sptPath, getServerRoot() ?? undefined);
});

ipcMain.handle("get-spt-version-override", () => versaoEscolhida());

// Testar conexão (issue #8): só lê, não muda nada.
ipcMain.handle("test-connection", async () => {
  const results = await testConnections(httpFetch);
  return { results, report: resumoTexto(results) };
});

ipcMain.handle("get-mod-sources", () => ({
  sources: MOD_SOURCES.map(({ key, label, siteUrl }) => ({ key, label, siteUrl })),
  activeKey: getModSource().key
}));

ipcMain.handle("set-mod-source", async (_event, key: string) => {
  const source = getSourceByKey(key);
  // Confere que a fonte responde ANTES de salvar. Salvar primeiro deixaria o
  // usuário preso numa fonte fora do ar, sem entender por que nada carrega.
  const motivo = await pingModSourceDetailed(source.apiBase);
  if (motivo !== null) return { success: false, message: `${source.label} didn't respond (${motivo}).` };
  store.set("modSourceKey", source.key);
  setModSource(source.key);
  return { success: true, activeKey: source.key };
});

ipcMain.handle("set-spt-version-override", (_event, value: unknown) => {
  escolherVersao(typeof value === "string" && value ? value : null);
});

ipcMain.handle("get-forge-spt-versions", () => getForgeSptVersions());

ipcMain.handle("get-forge-cache", () => {
  // Resultado de outra versão do SPT não vale: ofereceria o arquivo dela.
  if (store.get("forgeCacheKey") !== chaveDasAtualizacoes()) return { statusCache: null, checkedAt: null };
  return { statusCache: store.get("forgeStatusCache"), checkedAt: store.get("forgeCheckedAt") };
});

ipcMain.handle(
  "set-forge-cache",
  (_event, statusCache: { name: string; status: string; version?: string }[]) => {
    store.set("forgeStatusCache", statusCache as any);
    store.set("forgeCheckedAt", new Date().toISOString());
    store.set("forgeCacheKey", chaveDasAtualizacoes());
  }
);

ipcMain.handle("check-forge-updates", async (_event, mods: { name: string; originalName: string; version?: string; guid?: string; dllGuid?: string; type?: string }[], sptVersion: string) => {
  try {
    const result = await checkForgeUpdates(
      mods,
      sptVersion,
      (done, total) => {
        mainWindow?.webContents.send("forge-check-progress", { done, total });
      },
      store.get("sptPath") ?? undefined
    );
    return { success: true, result };
  } catch (err: any) {
    return { success: false, message: err?.message || "Failed to check for updates." };
  }
});

ipcMain.handle(
  "search-forge-mods",
  async (
    _event,
    params: {
      query?: string;
      categorySlug?: string;
      sptVersionConstraint?: string;
      markVersion?: string;
      perPage?: number;
      // Chega como texto do renderer; o searchForgeMods só aceita o que está na
      // lista fechada e ignora o resto.
      sort?: ForgeSort;
      page?: number;
      fikaOnly?: boolean;
    }
  ) => {
    try {
      const result = await searchForgeMods({
        ...params,
        sptPath: store.get("sptPath") ?? undefined,
        // A marcação de "já instalado" confere as pastas no disco, e numa
        // instalação dividida as de servidor ficam noutra raiz.
        serverRoot: getServerRoot() ?? undefined
      });
      return { success: true, result };
    } catch (err: any) {
      return { success: false, message: err?.message || "Failed to search mods on Forge." };
    }
  }
);

ipcMain.handle("get-forge-categories", () => getForgeCategories());

/**
 * Abre a página de um mod instalado na fonte. O endereço é resolvido pela API
 * na hora, porque a URL precisa do slug e o registro só guarda o id.
 */
ipcMain.handle("open-forge-mod-page", async (_event, modId: number, secao?: unknown) => {
  const base = await resolveForgeModPageUrl(modId);
  // Só a aba de versões é aceita como seção: o valor vem do renderer.
  const destino = base && secao === "versions" ? `${base}#versions` : base;
  if (!destino) return { success: false, message: "Couldn't find this mod's page on the source." };
  // Mesma allowlist do resto: só abre o que pertence à fonte ativa.
  if (!destino.startsWith(getModSource().siteUrl)) return { success: false, message: "Address is outside the active source." };
  shell.openExternal(destino);
  return { success: true };
});

ipcMain.handle("check-app-update", () => checkAppUpdate(app.getVersion()));

// --- IPC: aceleração de hardware (janela preta) ---
ipcMain.handle("get-hardware-acceleration", () => ({
  enabled: store.get("hardwareAcceleration") !== false,
  // O que vale AGORA pode diferir do salvo: a troca só vale ao reabrir.
  active: aceleracaoNaAbertura,
  autoDisabled: store.get("gpuAutoDisabled") === true
}));

ipcMain.handle("set-hardware-acceleration", (_evento, ligada: unknown) => {
  if (typeof ligada !== "boolean") return { success: false };
  store.set("hardwareAcceleration", ligada);
  store.set("gpuAutoDisabled", false);
  return { success: true };
});

ipcMain.handle("ack-gpu-notice", () => {
  store.set("gpuAutoDisabled", false);
});

// Reabre o app (pra uma troca de aceleração valer). Nunca no meio de uma
// instalação: o mod ficaria pela metade.
ipcMain.handle("relaunch-app", () => {
  if (instalandoAgora()) return { success: false, message: "An installation is still running. Try again when it finishes." };
  app.relaunch();
  app.exit(0);
  return { success: true };
});

// Dados pro relato de erro. O renderer não tem acesso a nada disso (sandbox), e
// são justamente as três perguntas que todo relato precisa responder: qual versão
// do app, qual sistema e onde reportar. homeDir vai junto só pra ser APAGADO do
// texto antes de copiar: caminho com o nome de usuário do Windows não precisa
// sair da máquina de ninguém.
ipcMain.handle("get-diagnostics", () => ({
  appVersion: app.getVersion(),
  os: `${process.platform === "win32" ? "Windows" : os.type()} ${os.release()} (${process.arch})`,
  homeDir: os.homedir(),
  reportPage: getModSource().modManagerPage ?? null
}));

// Copiar pelo main em vez do navigator.clipboard: a API do navegador exige
// contexto seguro e foco no documento, e página carregada de file:// nem sempre
// conta como segura. A do Electron funciona sempre.
ipcMain.handle("copy-text", (_event, texto: string) => {
  if (typeof texto !== "string" || texto.length > 20000) return { success: false };
  clipboard.writeText(texto);
  return { success: true };
});

/** Páginas de crédito linkadas no rodapé. Ver a allowlist logo abaixo. */
const CREDIT_URLS = [
  "https://github.com/GAVRIEL-911",
  // Botão "Buy me a coffee" do Sobre, nas configurações.
  "https://ko-fi.com/tioemir"
];

ipcMain.handle("open-release-page", (_event, url: string) => {
  // Só abre a página do mod na Forge ou o release no próprio repo — a URL vem do
  // processo renderer, que não é totalmente confiável pra mandar abrir qualquer
  // coisa no navegador.
  // A página do mod muda junto com a fonte, então a allowlist não pode ser um
  // domínio fixo: valida contra o site da fonte ativa e o repositório.
  const source = getModSource();
  const allowed =
    url.startsWith(source.siteUrl) ||
    /^https:\/\/github\.com\/Nevek20\/SPT_Mod_Manager\//.test(url) ||
    // Links de crédito que o próprio app renderiza. Comparação exata em vez de
    // prefixo: a lista existe pra abrir estas páginas e nada mais.
    CREDIT_URLS.includes(url);
  if (allowed) {
    shell.openExternal(url);
    return { success: true };
  }
  return { success: false };
});

ipcMain.handle("find-forge-downloads-for-names", async (_event, entries: { name: string; guid?: string; version?: string; id?: number }[]) => {
  try {
    return await findForgeDownloadsForNames(
      entries,
      (done, total) => {
        mainWindow?.webContents.send("forge-check-progress", { done, total });
      },
      store.get("sptPath") ?? undefined
    );
  } catch {
    return {};
  }
});

ipcMain.handle("find-forge-download-for-name", async (_event, name: string, sptVersion?: string) => {
  try {
    return await findForgeDownloadForName(name, sptVersion);
  } catch (err: any) {
    return { found: false };
  }
});

/**
 * O que a versão escolhida de um mod exige, cruzado com o que já está instalado.
 * O renderer chama isto ANTES de baixar, pra poder oferecer as dependências
 * junto — que é o momento em que dá pra evitar o problema, em vez de
 * diagnosticá-lo depois.
 *
 * A lista de instalados é montada aqui e não recebida do renderer: o scanMods é
 * a fonte de verdade, e mandar o renderer remontar isso abriria espaço pra
 * divergência silenciosa.
 */
/**
 * Versão em lote, para marcar a lista de resultados da busca de uma vez só.
 * As chaves vêm do renderer no formato `id:versao`.
 */
ipcMain.handle("fetch-mod-dependencies-batch", async (_event, chaves: string[]) => {
  try {
    const sptPath = store.get("sptPath");
    if (!sptPath || !Array.isArray(chaves) || chaves.length === 0) return {};
    const instalados = scanMods(sptPath, getServerRoot()!).map((m) => ({
      guid: m.guid,
      name: m.name,
      version: m.version,
      requiresGuids: m.requiresGuids
    }));
    return await fetchModDependenciesBatch(chaves, versaoDoSpt(), instalados);
  } catch {
    return {};
  }
});

ipcMain.handle("fetch-mod-dependencies", async (_event, modId: number | string, modVersion: string) => {
  try {
    const sptPath = store.get("sptPath");
    if (!sptPath) return [];
    const instalados = scanMods(sptPath, getServerRoot()!).map((m) => ({
      guid: m.guid,
      name: m.name,
      version: m.version,
      requiresGuids: m.requiresGuids
    }));
    return await fetchModDependencies(modId, modVersion, versaoDoSpt(), instalados);
  } catch {
    // Falhar aqui não pode impedir a instalação: a checagem é auxílio, não pedágio.
    return [];
  }
});

ipcMain.handle(
  "install-forge-mod",
  async (
    _event,
    jobId: unknown,
    downloadLink: unknown,
    suggestedName: unknown,
    forgeInfo?: { id?: number; name?: string; author?: string; version?: string; guid?: string },
    after?: unknown
  ) => {
    const sptPath = store.get("sptPath");
    if (!sptPath) return { success: false, message: "No SPT instance configured." };
    // Ids que precisam instalar antes deste (dependências). Vêm do renderer.
    const depois = Array.isArray(after)
      ? after.filter((x): x is string => typeof x === "string" && /^[\w-]{1,80}$/.test(x)).slice(0, 50)
      : [];
    if (typeof jobId !== "string" || !/^[\w-]{1,80}$/.test(jobId)) return { success: false, message: "Invalid download id." };
    if (typeof downloadLink !== "string" || !/^https?:\/\//i.test(downloadLink)) {
      return { success: false, message: "Invalid download link." };
    }
    const nome = typeof suggestedName === "string" && suggestedName.trim() ? suggestedName.slice(0, 200) : "mod";

    const info: Parameters<typeof criarTarefaDeDownload>[4] = { ...forgeInfo };
    const tarefa = criarTarefaDeDownload(sptPath, getServerRoot()!, downloadLink, nome, info);
    return filaDownloads.enqueue(jobId, nome, {
      download: tarefa.download,
      discard: tarefa.discard,
      get fromCache() {
        return tarefa.fromCache;
      },
      get restarted() {
        return tarefa.restarted;
      },
      install: () => {
        // O que já existe deste mesmo mod, pra instalação saber que é atualização.
        // Calculado na VEZ de instalar (já dentro do cadeado), não no clique: com
        // fila, outra instalação pode ter mexido nesse mod enquanto este esperava.
        // Montado aqui e não no renderer porque o scan é a fonte de verdade.
        info!.previous = findPreviousInstall(sptPath, getServerRoot()!, forgeInfo ?? {});
        return tarefa.install();
      }
    }, depois);
  }
);

ipcMain.handle("get-download-queue", () => filaDownloads.snapshot());

ipcMain.handle("download-queue-control", (_event, acao: unknown, jobId: unknown) => {
  if (typeof jobId !== "string") return false;
  switch (acao) {
    case "pause":
      return filaDownloads.pause(jobId);
    case "resume":
      return filaDownloads.resume(jobId);
    case "cancel":
      return filaDownloads.cancel(jobId);
    case "up":
      return filaDownloads.move(jobId, -1);
    case "down":
      return filaDownloads.move(jobId, 1);
    default:
      return false;
  }
});

ipcMain.handle("download-queue-cancel-waiting", () => filaDownloads.cancelWaiting());

ipcMain.handle("get-max-downloads", () => maxDownloads());

ipcMain.handle("set-max-downloads", (_event, n: unknown) => {
  if (typeof n !== "number" || !(MAX_DOWNLOADS_OPTIONS as readonly number[]).includes(n)) return maxDownloads();
  store.set("maxDownloads", n);
  filaDownloads.setMaxDownloads(n);
  return n;
});

function infoCache() {
  const info = getDownloadCache()?.info();
  return { limitGB: limiteCacheGB(), usedBytes: info?.usedBytes ?? 0, count: info?.count ?? 0 };
}

ipcMain.handle("get-download-cache-info", () => infoCache());

ipcMain.handle("set-download-cache-limit", (_event, gb: unknown) => {
  // Só os valores que a interface oferece: o número vem do renderer.
  if (typeof gb !== "number" || !(CACHE_LIMIT_OPTIONS_GB as readonly number[]).includes(gb)) return infoCache();
  store.set("downloadCacheGB", gb);
  getDownloadCache()?.setLimit(gb * GB);
  return infoCache();
});

ipcMain.handle("clear-download-cache", () => {
  const r = getDownloadCache()?.clear() ?? { removed: 0, kept: 0 };
  return { ...infoCache(), kept: r.kept };
});

ipcMain.handle("install-mod", async () => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };

  const result = await dialog.showOpenDialog({
    properties: ["openFile"],
    filters: [{ name: "Mod archive", extensions: ["zip", "7z", "rar"] }]
  });
  if (result.canceled || result.filePaths.length === 0) return { success: false, message: "Cancelled." };

  // Mesmo cadeado da fila: nunca duas instalações gravando o registro ao mesmo tempo.
  return filaDownloads.exclusive(() => instalarSeparado(sptPath, getServerRoot()!, result.filePaths[0]));
});

ipcMain.handle("install-mod-from-path", async (_event, filePath: string) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };

  const ext = path.extname(filePath).toLowerCase();
  if (ext !== ".zip" && ext !== ".7z" && ext !== ".rar") {
    return { success: false, message: `File "${path.basename(filePath)}" isn't .zip, .7z, or .rar.` };
  }

  return filaDownloads.exclusive(() => instalarSeparado(sptPath, getServerRoot()!, filePath));
});

ipcMain.handle("install-mod-confirm", (_event, tmpDir: string, archivePath: string) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };
  return filaDownloads.exclusive(() => finalizarSeparado(sptPath, getServerRoot()!, tmpDir, archivePath));
});

ipcMain.handle("install-mod-abort", (_event, tmpDir: string) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };
  return discardPendingInstall(sptPath, tmpDir);
});

ipcMain.handle("toggle-mod", (_event, mod: ModInfo) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };
  // Mesmo cadeado das instalações: as duas coisas gravam o registro.
  // Erro inesperado vira resposta, nunca exceção: uma exceção aqui parava as
  // ações em massa no meio e deixava a interface travada.
  return filaDownloads.exclusive(() => toggleMod(sptPath, getServerRoot()!, mod)).catch((err: unknown) => ({
    success: false,
    message: `Error toggling the mod: ${err instanceof Error ? err.message : String(err)}`
  }));
});

ipcMain.handle("uninstall-mod", (_event, mod: ModInfo) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };
  return filaDownloads.exclusive(() => uninstallMod(sptPath, getServerRoot()!, mod)).catch((err: unknown) => ({
    success: false,
    message: `Error removing the mod: ${err instanceof Error ? err.message : String(err)}`
  }));
});

ipcMain.handle("rename-mod", (_event, modId: string, alias: string) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };
  return filaDownloads.exclusive(() => setModAlias(sptPath, modId, alias));
});

ipcMain.handle("open-mod-folder", (_event, mod: ModInfo) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };

  const target = resolveModPath(sptPath, getServerRoot()!, mod);
  if (!fs.existsSync(target)) {
    return { success: false, message: "Mod path not found: " + target };
  }
  if (fs.statSync(target).isDirectory()) {
    shell.openPath(target);
  } else {
    shell.showItemInFolder(target);
  }
  return { success: true, message: "Folder opened." };
});

// --- IPC: iniciar servidor e launcher ---
// Pedido do .dussim: com o app aberto o tempo todo, abrir o servidor e o
// launcher sem sair dele fecha o ciclo "instala, testa, ajusta". Ver launch.ts.
function alvoValido(alvo: unknown): alvo is "server" | "launcher" {
  return alvo === "server" || alvo === "launcher";
}

ipcMain.handle("get-launch-targets", () => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { server: false, launcher: false };
  const serverRoot = getServerRoot()!;
  return {
    server: findSptExecutable(sptPath, serverRoot, "server") !== null,
    launcher: findSptExecutable(sptPath, serverRoot, "launcher") !== null
  };
});

ipcMain.handle("launch-spt", async (_event, alvo: unknown) => {
  if (!alvoValido(alvo)) return { success: false, message: "Invalid target." };
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };
  const exe = findSptExecutable(sptPath, getServerRoot()!, alvo);
  if (!exe) {
    return {
      success: false,
      message: alvo === "server" ? "SPT.Server.exe wasn't found in this instance." : "SPT.Launcher.exe wasn't found in this instance."
    };
  }
  // Clicar duas vezes subiria dois servidores brigando pela mesma porta.
  if (await estaRodando(exe)) {
    return { success: false, message: alvo === "server" ? "The server is already running." : "The launcher is already running." };
  }
  try {
    await iniciarExecutavel(exe, { console: alvo === "server" });
    return { success: true, message: alvo === "server" ? "Starting the SPT server..." : "Starting the SPT launcher..." };
  } catch (err) {
    return { success: false, message: `Couldn't start ${path.basename(exe)}: ${err instanceof Error ? err.message : String(err)}` };
  }
});

// --- IPC: vínculo manual com a página do mod ---
ipcMain.handle("set-manual-forge-match", async (_event, folderName: unknown, referencia: unknown, versao: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };
  if (typeof folderName !== "string" || !folderName || folderName.length > 260) return { success: false, message: "Invalid mod." };
  if (typeof referencia !== "string" || referencia.length > 500) return { success: false, message: "Paste the mod's page address or its numeric id." };
  try {
    return await setManualForgeMatch(sptPath, folderName, referencia, typeof versao === "string" ? versao : undefined);
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle("set-manual-version", (_event, folderName: unknown, versao: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured." };
  if (typeof folderName !== "string" || !folderName || folderName.length > 260) return { success: false, message: "Invalid mod." };
  if (typeof versao !== "string" || versao.length > 64) return { success: false, message: "Invalid mod." };
  return setManualVersion(sptPath, folderName, versao);
});

ipcMain.handle("clear-manual-forge-match", (_event, folderName: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof folderName !== "string" || !folderName) return { success: false };
  clearManualForgeMatch(sptPath, folderName);
  return { success: true };
});

// "Atualizar mesmo assim" de uma atualização bloqueada: a fonte não manda o
// link junto com o bloqueio, então ele é buscado na lista de versões do mod.
ipcMain.handle("resolve-version-link", async (_event, modId: unknown, versao: unknown) => {
  if (typeof modId !== "number" || typeof versao !== "string" || versao.length > 64) return null;
  try {
    return await resolveVersionDownloadLink(modId, versao);
  } catch {
    return null;
  }
});

ipcMain.handle("fetch-mod-fika", async (_event, ids: unknown) => {
  if (!Array.isArray(ids)) return {};
  try {
    return await fetchModFika(ids.filter((id): id is number => typeof id === "number"));
  } catch {
    return {};
  }
});

// --- IPC: perfis de mods (ver profiles.ts) ---
// Trocar de perfil move pastas de mod: com o jogo ou o servidor aberto, os
// arquivos estão travados e a troca ficaria pela metade.
async function jogoOuServidorAbertos(): Promise<boolean> {
  const sptPath = store.get("sptPath");
  const serverExe = sptPath ? findSptExecutable(sptPath, getServerRoot()!, "server") : null;
  const checagens = [estaRodando("EscapeFromTarkov.exe")];
  if (serverExe) checagens.push(estaRodando(serverExe));
  return (await Promise.all(checagens)).some(Boolean);
}

function semInstancia() {
  return { success: false, message: "No SPT instance configured." };
}

ipcMain.handle("list-profiles", () => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { active: "", profiles: [] };
  return listProfiles(sptPath, getServerRoot()!);
});

ipcMain.handle("create-profile", (_event, nome: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return semInstancia();
  return filaDownloads.exclusive(() => createProfile(sptPath, getServerRoot()!, typeof nome === "string" ? nome : ""));
});

ipcMain.handle("rename-profile", (_event, id: unknown, nome: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof id !== "string") return semInstancia();
  return filaDownloads.exclusive(() => renameProfile(sptPath, getServerRoot()!, id, typeof nome === "string" ? nome : ""));
});

ipcMain.handle("delete-profile", (_event, id: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof id !== "string") return semInstancia();
  return filaDownloads.exclusive(() => {
    const r = deleteProfile(sptPath, getServerRoot()!, id);
    if (r.success) deletePendingForProfile(sptPath, id);
    return r;
  });
});

ipcMain.handle("switch-profile", async (_event, id: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof id !== "string") return { ...semInstancia(), missing: [], disabled: [], failed: [] };
  if (await jogoOuServidorAbertos()) {
    return {
      success: false,
      message: "Close the game and the SPT server before switching mod profiles.",
      missing: [],
      disabled: [],
      failed: []
    };
  }
  // Mesmo cadeado das instalações: trocar no meio de uma instalação misturaria os dois.
  return filaDownloads.exclusive(() => switchProfile(sptPath, getServerRoot()!, id));
});

// --- IPC: verificar e reparar a instalação (ver health.ts) ---
// A interface recebe o problema SEM as ações (caminhos de origem/destino): elas
// são recalculadas no reparo, a partir do id.
ipcMain.handle("check-installation", (_event, rapida: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return [];
  try {
    return checkInstallation(sptPath, getServerRoot()!, { rapida: rapida === true }).map(({ acoes, ...p }) => ({
      ...p,
      hasFix: !!acoes?.length
    }));
  } catch {
    return [];
  }
});

ipcMain.handle("repair-problems", async (_event, ids: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || !Array.isArray(ids)) return { success: false, done: 0, failed: 0, error: "No SPT instance configured." };
  // Mexer em pasta de mod com o jogo ou o servidor abertos falha pela metade.
  if (await jogoOuServidorAbertos()) {
    return { success: false, done: 0, failed: ids.length, error: "Close the game and the SPT server before repairing the installation." };
  }
  return filaDownloads.exclusive(() => {
    let done = 0;
    let failed = 0;
    let error: string | undefined;
    for (const id of ids) {
      if (typeof id !== "string" || id.length > 600) continue;
      const r = repairProblem(sptPath, getServerRoot()!, id);
      if (r.success) done++;
      else {
        failed++;
        error ??= r.error;
      }
    }
    return { success: failed === 0, done, failed, error };
  });
});

// ---- Addons ----
ipcMain.handle("fetch-addons", async (_event, pais: unknown) => {
  const sptPath = store.get("sptPath");
  const installed = sptPath ? listInstalledAddons(sptPath) : [];
  if (!pais || typeof pais !== "object") return { success: true, addons: [], installed };
  const limpo: Record<number, string | undefined> = {};
  for (const [k, v] of Object.entries(pais as Record<string, unknown>).slice(0, 2000)) {
    const id = Number(k);
    if (Number.isInteger(id) && id > 0) limpo[id] = typeof v === "string" ? v.slice(0, 40) : undefined;
  }
  try {
    return { success: true, addons: await fetchAddonsForMods(limpo), installed };
  } catch (err) {
    return { success: false, addons: [], installed, message: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle("browse-addons", async (_event, params: unknown, pais: unknown) => {
  const p = (params ?? {}) as { query?: unknown; page?: unknown; modIds?: unknown; perPage?: unknown };
  const modIds = Array.isArray(p.modIds) ? p.modIds.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 150) : undefined;
  const limpo: Record<number, string | undefined> = {};
  if (pais && typeof pais === "object") {
    for (const [k, v] of Object.entries(pais as Record<string, unknown>).slice(0, 2000)) {
      const id = Number(k);
      if (Number.isInteger(id) && id > 0) limpo[id] = typeof v === "string" ? v.slice(0, 40) : undefined;
    }
  }
  try {
    const r = await browseAddons({ query: typeof p.query === "string" ? p.query : undefined, page: Number(p.page) || 1, modIds, perPage: Number(p.perPage) || undefined }, limpo);
    return { success: true, ...r };
  } catch (err) {
    return { success: false, items: [], page: 1, lastPage: 1, total: 0, message: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle("list-installed-addons", () => {
  const sptPath = store.get("sptPath");
  return sptPath ? listInstalledAddons(sptPath) : [];
});

ipcMain.handle("install-addon", async (_event, info: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return semInstancia();
  const i = info as { addonId?: unknown; name?: unknown; version?: unknown; link?: unknown; modId?: unknown } | null;
  if (!i || !Number.isInteger(i.addonId) || typeof i.name !== "string" || typeof i.version !== "string" || typeof i.link !== "string") {
    return { success: false, message: "Invalid addon." };
  }
  // O link vem da interface: só baixa do site da fonte ativa (ele redireciona pro arquivo).
  if (!i.link.startsWith(getModSource().siteUrl)) return { success: false, message: "Address is outside the active source." };
  const dados = {
    addonId: i.addonId as number,
    name: i.name.slice(0, 200),
    version: i.version.slice(0, 40),
    modId: Number.isInteger(i.modId) ? (i.modId as number) : undefined
  };
  const serverRoot = getServerRoot()!;
  return filaDownloads.exclusive(async () => {
    const tarefa = criarTarefaDeDownload(sptPath, serverRoot, i.link as string, `addon-${dados.addonId}`, { version: dados.version }, (arquivo) =>
      installAddonFromArchive(sptPath, serverRoot, arquivo, dados)
    );
    try {
      await tarefa.download(AbortSignal.timeout(10 * 60 * 1000), () => {});
    } catch (err) {
      tarefa.discard();
      return { success: false, message: `Couldn't download addon "${dados.name}": ${err instanceof Error ? err.message : String(err)}` };
    }
    return tarefa.install();
  });
});

ipcMain.handle("uninstall-addon", (_event, addonId: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || !Number.isInteger(addonId)) return { success: false, message: "Invalid addon." };
  return filaDownloads.exclusive(() => uninstallAddon(sptPath, getServerRoot()!, addonId as number));
});

ipcMain.handle("list-quarantine", () => {
  const sptPath = store.get("sptPath");
  return sptPath ? listQuarantine(sptPath) : [];
});

ipcMain.handle("restore-quarantine", (_event, id: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof id !== "string") return { success: false, message: "No SPT instance configured." };
  return filaDownloads.exclusive(() => restoreQuarantine(sptPath, id));
});

ipcMain.handle("empty-quarantine", (_event, id: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, removed: 0 };
  return filaDownloads.exclusive(() => emptyQuarantine(sptPath, typeof id === "string" ? id : undefined));
});

ipcMain.handle("export-profile", async () => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return semInstancia();
  const data = exportProfile(sptPath, getServerRoot()!);
  if (!data) return { success: false, message: "Mod profile not found." };
  const sugestao = `${data.profileName.replace(/[<>:"/\\|?*]+/g, "_")}.spt-modprofile.json`;
  const result = await dialog.showSaveDialog({
    defaultPath: sugestao,
    filters: [{ name: "JSON", extensions: ["json"] }]
  });
  if (result.canceled || !result.filePath) return { success: false, message: "Cancelled." };
  fs.writeFileSync(result.filePath, JSON.stringify(data, null, 2), "utf-8");
  return { success: true, message: `List exported with ${data.mods.length} mod(s) to ${path.basename(result.filePath)}.` };
});

ipcMain.handle("import-profile", async () => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return semInstancia();
  const result = await dialog.showOpenDialog({
    properties: ["openFile"],
    filters: [{ name: "JSON", extensions: ["json"] }]
  });
  if (result.canceled || result.filePaths.length === 0) return { success: false, message: "Cancelled." };
  try {
    const arquivo = result.filePaths[0];
    // Lista de mods é texto pequeno; acima disso é arquivo errado.
    if (fs.statSync(arquivo).size > 20 * 1024 * 1024) {
      return { success: false, message: "This file doesn't look like a mod list exported by this app." };
    }
    const parsed = JSON.parse(fs.readFileSync(arquivo, "utf-8"));
    return filaDownloads.exclusive(() => importProfile(sptPath, getServerRoot()!, parsed, arquivo));
  } catch (err) {
    return { success: false, message: "Error reading the file: " + (err as Error).message };
  }
});

async function escolherPastaFonte(): Promise<{ success: boolean; path?: string; message?: string }> {
  const sptPath = store.get("sptPath");
  if (!sptPath) return semInstancia();
  const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
  if (result.canceled || result.filePaths.length === 0) return { success: false, message: "Cancelled." };
  const chosen = result.filePaths[0];
  const resolved = resolveSptInstance(chosen);
  if (!resolved) {
    return {
      success: false,
      message: "Couldn't find an SPT instance in that folder or its direct subfolders. Select the folder that has SPT.Server.exe."
    };
  }
  return { success: true, path: resolved.instance.clientRoot };
}

function versaoAlvo(): string | undefined {
  const sptPath = store.get("sptPath");
  if (!sptPath) return undefined;
  return store.get("sptVersionOverride") ?? detectSptSemver(sptPath, getServerRoot() ?? undefined) ?? undefined;
}

function perfilAtivoId(): string {
  const sptPath = store.get("sptPath");
  if (!sptPath) return "default";
  return storedActiveProfile(sptPath, getServerRoot()!).id;
}

ipcMain.handle("preview-transfer", async () => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { success: false, message: "No SPT instance configured.", copyPackages: false, rows: [] };
  const fonte = await escolherPastaFonte();
  if (!fonte.success || !fonte.path) return { success: false, message: fonte.message ?? "Cancelled.", copyPackages: false, rows: [] };
  const versoes = detectVersions(fonte.path, sptPath);
  const alvo = versaoAlvo() ?? versoes.target;
  const prev = await previewTransfer(fonte.path, sptPath, versoes.source, alvo);
  return { ...prev, sourcePath: fonte.path };
});

ipcMain.handle("start-transfer", async (_event, sourcePath: unknown, profileId: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof sourcePath !== "string") return { success: false, message: "No SPT instance configured.", pending: [], toInstall: [], copied: [] };
  const versoes = detectVersions(sourcePath, sptPath);
  const alvo = versaoAlvo() ?? versoes.target;
  if (mesmoMajorMinor(versoes.source, alvo) && (await jogoOuServidorAbertos())) {
    return { success: false, message: "Close the game and the SPT server before copying mod packages.", pending: [], toInstall: [], copied: [] };
  }
  const id = typeof profileId === "string" && profileId ? profileId : perfilAtivoId();
  return startTransfer(sourcePath, sptPath, versoes.source, alvo, id);
});

ipcMain.handle("list-pending", (_event, profileId: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return [];
  const id = typeof profileId === "string" && profileId ? profileId : perfilAtivoId();
  return listPending(sptPath, id);
});

ipcMain.handle("recheck-pending", async (_event, profileId: unknown, keys: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath) return { pending: [] as PendingItem[], toInstall: [] as PreviewRow[] };
  const id = typeof profileId === "string" && profileId ? profileId : perfilAtivoId();
  const todos = listPending(sptPath, id);
  const itens = Array.isArray(keys) ? todos.filter((p) => keys.includes(p.key)) : todos;
  const alvo = versaoAlvo();
  return recheckPending(sptPath, alvo, id, itens);
});

ipcMain.handle("remove-pending", (_event, profileId: unknown, key: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof key !== "string") return { success: false };
  const id = typeof profileId === "string" && profileId ? profileId : perfilAtivoId();
  removePending(sptPath, id, key);
  return { success: true };
});

ipcMain.handle("suggest-ports", async (_event, profileId: unknown, key: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof key !== "string") return { success: false, reason: "not-found", candidates: [] };
  const id = typeof profileId === "string" && profileId ? profileId : perfilAtivoId();
  return suggestPortsForPending(sptPath, id, key, versaoAlvo() ?? "");
});

ipcMain.handle("link-pending", async (_event, profileId: unknown, key: unknown, referencia: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof key !== "string" || typeof referencia !== "string") {
    return { success: false, message: "Invalid link.", pending: [] as PendingItem[], toInstall: [] as PreviewRow[] };
  }
  const parsed = parseForgeModReference(referencia);
  if (!parsed) return { success: false, message: "Couldn't parse that mod page.", pending: [], toInstall: [] };
  const achado = await resolverReferenciaForge(parsed);
  if (!achado) return { success: false, message: "That mod page wasn't found in the catalogue.", pending: [], toInstall: [] };
  const id = typeof profileId === "string" && profileId ? profileId : perfilAtivoId();
  const item = linkPendingItem(sptPath, id, key, achado.id);
  if (!item) return { success: false, message: "Waiting item not found.", pending: listPending(sptPath, id), toInstall: [] };
  const r = await recheckPending(sptPath, versaoAlvo(), id, [item]);
  return { success: true, message: "Linked.", pending: listPending(sptPath, id), toInstall: r.toInstall };
});

ipcMain.handle("set-pending-status", (_event, profileId: unknown, key: unknown, status: unknown, lastError: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof key !== "string") return { success: false };
  const id = typeof profileId === "string" && profileId ? profileId : perfilAtivoId();
  if (status !== "waiting" && status !== "unmatched" && status !== "installing" && status !== "failed") return { success: false };
  setPendingStatus(sptPath, id, key, status, typeof lastError === "string" ? lastError : undefined);
  return { success: true };
});

ipcMain.handle("copy-configs", async (_event, sourcePath: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof sourcePath !== "string") return semInstancia();
  if (await jogoOuServidorAbertos()) return { success: false, message: "Close the game and the SPT server first." };
  const versoes = detectVersions(sourcePath, sptPath);
  return filaDownloads.exclusive(() => copyConfigs(sourcePath, sptPath, versoes.source, versaoAlvo() ?? versoes.target));
});

ipcMain.handle("copy-saves", async (_event, sourcePath: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof sourcePath !== "string") return semInstancia();
  if (await jogoOuServidorAbertos()) return { success: false, message: "Close the game and the SPT server first." };
  const versoes = detectVersions(sourcePath, sptPath);
  return filaDownloads.exclusive(() => copySavesFrom(sourcePath, sptPath, versoes.source, versaoAlvo() ?? versoes.target));
});

ipcMain.handle("copy-keybinds", async (_event, sourcePath: unknown) => {
  const sptPath = store.get("sptPath");
  if (!sptPath || typeof sourcePath !== "string") return semInstancia();
  if (await jogoOuServidorAbertos()) return { success: false, message: "Close the game and the SPT server first." };
  return filaDownloads.exclusive(() => applyKeybinds(sourcePath, sptPath));
});

ipcMain.handle("pick-spt-folder", async () => escolherPastaFonte());
