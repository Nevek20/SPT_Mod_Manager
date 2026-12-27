/**
 * Verificar e reparar a instalação (0.9.0).
 *
 * Procura o que deixa uma instalação do SPT quebrada sem que a pessoa saiba
 * por quê, e oferece consertar:
 *   - mod de client na pasta de servidor (e vice-versa);
 *   - mod aninhado demais (o .zip extraído com uma pasta a mais por cima);
 *   - "user/mods" fantasma na raiz do jogo (layout dividido do 4.1: o servidor
 *     só lê o user/mods de SPT_Runtime);
 *   - o mesmo mod nas pastas ativa e desativada;
 *   - duas pastas do mesmo mod (mesmo GUID), uma delas sobra de versão antiga;
 *   - client do SPT de outra versão que o servidor (só avisa: o app não distribui SPT);
 *   - mod de client feito pra outro SPT, que impede o jogo de abrir ou não carrega;
 *   - restos de download/extração do próprio app.
 *
 * Nada é apagado: o que sai vai pra uma QUARENTENA dentro da pasta de dados do
 * app (user/spt-mod-manager/quarantine), de onde dá pra restaurar. A única
 * exceção são os restos temporários do próprio app.
 *
 * O reparo nunca confia no que a interface manda: ela manda só o id do
 * problema, e o backend roda a checagem de novo e aplica o conserto que ELE
 * calculou. Assim um caminho adulterado não vira um "mover" pra qualquer lugar.
 */
import fs from "fs";
import path from "path";
import { lerAssembly } from "./dotnet";
import {
  SPT_CORE_DLLS,
  alvoDoPlugin,
  detectSptSemver,
  efeitoNoClient,
  getMetaDir,
  guidDaEntrada,
  isProtectedClientEntry,
  readDllModMetadata,
  scanMods
} from "./modManager";
import { readExeProductVersion } from "./peVersion";
import { lerVersao } from "./semver";

export type ProblemKind =
  | "client-in-server-folder"
  | "server-in-client-folder"
  | "nested-too-deep"
  | "ghost-user-mods"
  | "duplicate-folders"
  | "duplicate-guid"
  | "spt-core-mismatch"
  | "client-game-exits"
  | "client-ignored"
  | "leftover-temp"
  | "empty-patcher";

export type Acao =
  | { tipo: "mover"; de: string; para: string }
  | { tipo: "quarentena"; caminho: string; motivo: ProblemKind }
  | { tipo: "apagar"; caminho: string };

export interface Problema {
  /** Estável entre checagens: tipo + caminho relativo. */
  id: string;
  kind: ProblemKind;
  severity: "error" | "warning" | "info";
  /** Valores pra montar o texto na interface (nome do mod, versões...). */
  params: Record<string, string>;
  /** Caminhos envolvidos, relativos à pasta da instância, pra mostrar. */
  paths: string[];
  /** Conserto automático, quando existe. Sem ele, o problema só é explicado. */
  acoes?: Acao[];
}

const PREFIXOS_TEMP = [".tmp-forge-download-", ".tmp-mod-extract-"];
/** Resto temporário mais novo que isso pode ser de uma instalação em andamento. */
const IDADE_MINIMA_TEMP_MS = 10 * 60 * 1000;

function listar(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function existe(p: string): boolean {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Caminho pra mostrar: relativo à raiz do jogo quando dá, com barras normais. */
function rel(clientRoot: string, p: string): string {
  const r = path.relative(clientRoot, p);
  return (r && !r.startsWith("..") ? r : p).split(path.sep).join("/");
}

/** DLLs de um mod. Por padrão até dois níveis abaixo, sem entrar em node_modules etc. */
function dllsDe(alvo: string, limite = 12, niveis = 1): string[] {
  if (alvo.toLowerCase().endsWith(".dll")) return existe(alvo) ? [alvo] : [];
  const out: string[] = [];
  const anda = (dir: string, profundidade: number) => {
    for (const e of listar(dir)) {
      if (out.length >= limite) return;
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name.toLowerCase().endsWith(".dll")) out.push(p);
      else if (e.isDirectory() && profundidade > 0) anda(p, profundidade - 1);
    }
  };
  anda(alvo, niveis);
  return out;
}

/**
 * De que lado este mod é. Só o mod de SERVIDOR tem o bloco ModMetadata (ou um
 * package.json, no SPT 3.x); o de client tem o atributo BepInPlugin. Na dúvida,
 * "desconhecido", e aí nada é movido.
 */
export function ladoDoMod(alvo: string): "server" | "client" | "unknown" {
  if (!alvo.toLowerCase().endsWith(".dll") && existe(path.join(alvo, "package.json"))) return "server";
  const dlls = dllsDe(alvo);
  if (dlls.some((d) => {
    const m = readDllModMetadata(d, "server");
    return !!(m.guid || m.version);
  })) {
    return "server";
  }
  // Pelas REFERÊNCIAS do assembly, não por atributo. Até a 0.9.0 o teste de
  // client era "o leitor de BepInPlugin achou um GUID", e ele aceita os
  // atributos genéricos de qualquer DLL .NET (nome do assembly, "Release",
  // AssemblyVersion): o SAIN.ServerInterop.dll, ajudante da parte de servidor
  // do SAIN, virava "mod de client na pasta do servidor" numa instalação limpa.
  const refs = dlls.map(referenciasDoDll);
  if (refs.some((r) => r.servidor)) return "server";
  if (refs.some((r) => r.client)) return "client";
  return "unknown";
}

/** O assembly referencia o servidor do SPT 4 ou o BepInEx? Exportado pra teste. */
export function referenciasDoDll(dll: string): { servidor: boolean; client: boolean } {
  try {
    const b = fs.readFileSync(dll);
    if (b.length < 2 || b[0] !== 0x4d || b[1] !== 0x5a) return { servidor: false, client: false };
    return {
      servidor: b.includes("SPTarkov.Server.Core") || b.includes("SPTarkov.DI"),
      client: b.includes("BepInEx") && !b.includes("SPTarkov.Server.Core")
    };
  } catch {
    return { servidor: false, client: false };
  }
}

function pastas(clientRoot: string, serverRoot: string) {
  return {
    serverMods: path.join(serverRoot, "user", "mods"),
    serverDesativados: path.join(serverRoot, "user", "mods.disabled"),
    plugins: path.join(clientRoot, "BepInEx", "plugins"),
    pluginsDesativados: path.join(clientRoot, "BepInEx", "plugins.disabled")
  };
}

function temConteudo(dir: string): boolean {
  for (const e of listar(dir)) {
    if (e.isFile()) return true;
    if (e.isDirectory() && temConteudo(path.join(dir, e.name))) return true;
  }
  return false;
}

export interface OpcoesChecagem {
  /** Rápida: só o que dá pra ver listando pastas, sem ler DLL. É a da abertura. */
  rapida?: boolean;
  /** Pra testes: "agora" controlável. */
  agora?: number;
}

export function checkInstallation(clientRoot: string, serverRoot: string, opcoes: OpcoesChecagem = {}): Problema[] {
  const problemas: Problema[] = [];
  const p = pastas(clientRoot, serverRoot);
  const agora = opcoes.agora ?? Date.now();

  // --- user/mods fantasma (layout dividido) ---
  if (path.resolve(clientRoot) !== path.resolve(serverRoot)) {
    const fantasma = path.join(clientRoot, "user", "mods");
    const entradas = listar(fantasma);
    if (entradas.length > 0) {
      const acoes: Acao[] = entradas.map((e) => {
        const de = path.join(fantasma, e.name);
        const para = path.join(p.serverMods, e.name);
        // Já existe no lugar certo: a do fantasma é sobra, vai pra quarentena.
        return existe(para) ? { tipo: "quarentena" as const, caminho: de, motivo: "ghost-user-mods" as const } : { tipo: "mover" as const, de, para };
      });
      problemas.push({
        id: `ghost-user-mods:${rel(clientRoot, fantasma)}`,
        kind: "ghost-user-mods",
        severity: "error",
        params: { count: String(entradas.length), from: rel(clientRoot, fantasma), to: rel(clientRoot, p.serverMods) },
        paths: entradas.map((e) => rel(clientRoot, path.join(fantasma, e.name))),
        acoes
      });
    }
  }

  // --- mesmo mod nas pastas ativa e desativada ---
  for (const [ativos, desativados] of [
    [p.serverMods, p.serverDesativados],
    [p.plugins, p.pluginsDesativados]
  ]) {
    const nomesAtivos = new Set(listar(ativos).map((e) => e.name.toLowerCase()));
    for (const e of listar(desativados)) {
      if (!nomesAtivos.has(e.name.toLowerCase()) || isProtectedClientEntry(e.name)) continue;
      const copia = path.join(desativados, e.name);
      problemas.push({
        id: `duplicate-folders:${rel(clientRoot, copia)}`,
        kind: "duplicate-folders",
        severity: "warning",
        params: { name: e.name },
        paths: [rel(clientRoot, path.join(ativos, e.name)), rel(clientRoot, copia)],
        // A cópia ATIVA é a que o jogo usa: fica. A desativada vai pra quarentena.
        acoes: [{ tipo: "quarentena", caminho: copia, motivo: "duplicate-folders" }]
      });
    }
  }

  // --- mod aninhado demais ---
  // Parte de servidor fora de user/mods/<mod> nunca carrega: o servidor só lê o
  // primeiro nível. Já um BepInEx/plugins aninhado em plugins/<mod> funciona (o
  // BepInEx carrega subpastas), e mover ali poderia quebrar mod que acha os
  // próprios arquivos pelo caminho: esse caso fica de fora.
  const servidorAninhado: [string[], string][] = [
    [["user", "mods"], p.serverMods],
    [["SPT_Runtime", "user", "mods"], p.serverMods],
    [["SPT", "user", "mods"], p.serverMods]
  ];
  const destinosPorBase: [string, [string[], string][]][] = [
    [p.serverMods, [...servidorAninhado, [["BepInEx", "plugins"], p.plugins]]],
    [p.plugins, servidorAninhado]
  ];
  for (const [base, destinosAninhados] of destinosPorBase) {
    for (const e of listar(base)) {
      if (!e.isDirectory() || isProtectedClientEntry(e.name)) continue;
      const externa = path.join(base, e.name);
      // Mod de servidor de verdade (DLL ou package.json no primeiro nível) que
      // por acaso tem uma subpasta com esse nome: não é aninhamento.
      if (base === p.serverMods && listar(externa).some((f) => f.isFile() && /\.dll$|^package\.json$/i.test(f.name))) continue;
      const acoes: Acao[] = [];
      const achados: string[] = [];
      for (const [partes, destino] of destinosAninhados) {
        const interna = path.join(externa, ...partes);
        for (const f of listar(interna)) {
          const de = path.join(interna, f.name);
          const para = path.join(destino, f.name);
          achados.push(rel(clientRoot, de));
          acoes.push(existe(para) ? { tipo: "quarentena", caminho: de, motivo: "nested-too-deep" } : { tipo: "mover", de, para });
        }
      }
      if (acoes.length === 0) continue;
      // Depois de tirar o conteúdo, a pasta de fora costuma sobrar vazia: sai
      // junto, senão vira um "mod" fantasma. Se ainda tiver arquivo (os DLLs
      // de client de um pacote extraído inteiro em plugins/), fica onde está.
      acoes.push({ tipo: "quarentena", caminho: externa, motivo: "nested-too-deep" });
      problemas.push({
        id: `nested-too-deep:${rel(clientRoot, externa)}`,
        kind: "nested-too-deep",
        severity: "error",
        params: { name: e.name },
        paths: achados,
        acoes
      });
    }
  }

  // --- restos temporários do próprio app ---
  for (const raiz of new Set([clientRoot, serverRoot])) {
    for (const e of listar(raiz)) {
      if (!PREFIXOS_TEMP.some((pre) => e.name.startsWith(pre))) continue;
      const alvo = path.join(raiz, e.name);
      let idade = Infinity;
      try {
        idade = agora - fs.statSync(alvo).mtimeMs;
      } catch {
        // sem data: trata como velho
      }
      if (idade < IDADE_MINIMA_TEMP_MS) continue; // pode ser uma instalação em andamento
      problemas.push({
        id: `leftover-temp:${rel(clientRoot, alvo)}`,
        kind: "leftover-temp",
        severity: "info",
        params: { name: e.name },
        paths: [rel(clientRoot, alvo)],
        acoes: [{ tipo: "apagar", caminho: alvo }]
      });
    }
  }

  // --- prepatcher de servidor sem .json ---
  // O servidor do SPT 4 lê toda pasta de user/patchers antes de qualquer mod, e
  // uma sem .json no primeiro nível derruba ele: "Failed to locate an enum
  // prepatch JSON file for mod: <GUID>". Acontece quando o mod sai e a pasta
  // fica (era o que o app fazia até a 0.8.x). Barato: entra na checagem rápida.
  const patchers = path.join(serverRoot, "user", "patchers");
  for (const e of listar(patchers)) {
    if (!e.isDirectory()) continue;
    const pasta = path.join(patchers, e.name);
    if (listar(pasta).some((f) => f.isFile() && /\.json$/i.test(f.name))) continue;
    problemas.push({
      id: `empty-patcher:${rel(clientRoot, pasta)}`,
      kind: "empty-patcher",
      severity: "error",
      params: { name: e.name },
      paths: [rel(clientRoot, pasta)],
      // Vazia de verdade: apaga. Com qualquer arquivo dentro, vai pra quarentena.
      acoes: [temConteudo(pasta) ? { tipo: "quarentena", caminho: pasta, motivo: "empty-patcher" } : { tipo: "apagar", caminho: pasta }]
    });
  }

  if (opcoes.rapida) return problemas;

  // ===== daqui pra baixo lê DLL: só na checagem completa =====

  // --- mod do lado errado ---
  for (const pasta of [p.serverMods, p.serverDesativados]) {
    for (const e of listar(pasta)) {
      const alvo = path.join(pasta, e.name);
      if (ladoDoMod(alvo) !== "client") continue;
      const destinoBase = pasta === p.serverMods ? p.plugins : p.pluginsDesativados;
      const para = path.join(destinoBase, e.name);
      problemas.push({
        id: `client-in-server-folder:${rel(clientRoot, alvo)}`,
        kind: "client-in-server-folder",
        severity: "error",
        params: { name: e.name, to: rel(clientRoot, destinoBase) },
        paths: [rel(clientRoot, alvo)],
        acoes: existe(para) ? [{ tipo: "quarentena", caminho: alvo, motivo: "client-in-server-folder" }] : [{ tipo: "mover", de: alvo, para }]
      });
    }
  }
  for (const pasta of [p.plugins, p.pluginsDesativados]) {
    for (const e of listar(pasta)) {
      if (isProtectedClientEntry(e.name)) continue;
      const alvo = path.join(pasta, e.name);
      if (ladoDoMod(alvo) !== "server") continue;
      const destinoBase = pasta === p.plugins ? p.serverMods : p.serverDesativados;
      // DLL solta de servidor precisa de pasta própria em user/mods.
      const para = e.name.toLowerCase().endsWith(".dll")
        ? path.join(destinoBase, e.name.slice(0, -4), e.name)
        : path.join(destinoBase, e.name);
      problemas.push({
        id: `server-in-client-folder:${rel(clientRoot, alvo)}`,
        kind: "server-in-client-folder",
        severity: "error",
        params: { name: e.name, to: rel(clientRoot, destinoBase) },
        paths: [rel(clientRoot, alvo)],
        acoes: existe(para) ? [{ tipo: "quarentena", caminho: alvo, motivo: "server-in-client-folder" }] : [{ tipo: "mover", de: alvo, para }]
      });
    }
  }

  // --- duas pastas do mesmo mod (mesmo GUID e mesmo lado) ---
  let mods: ReturnType<typeof scanMods> = [];
  try {
    mods = scanMods(clientRoot, serverRoot);
  } catch {
    mods = [];
  }
  const porGuid = new Map<string, typeof mods>();
  for (const m of mods) {
    const guid = guidDaEntrada(m);
    if (!guid || m.manifestOnly || m.duplicateOnDisk) continue;
    const k = `${m.type}:${guid}`;
    porGuid.set(k, [...(porGuid.get(k) ?? []), m]);
  }
  for (const [chave, grupo] of porGuid) {
    if (new Set(grupo.map((m) => m.id)).size < 2) continue;
    const ordenado = [...grupo].sort((a, b) => compararVersoes(a.version, b.version));
    const maisVelho = ordenado[0];
    const maisNovo = ordenado[ordenado.length - 1];
    const diferentes = compararVersoes(maisVelho.version, maisNovo.version) < 0;
    const caminho = (m: (typeof mods)[number]) =>
      m.type === "server"
        ? path.join(m.enabled ? p.serverMods : p.serverDesativados, m.id)
        : path.join(m.enabled ? p.plugins : p.pluginsDesativados, m.id);
    problemas.push({
      id: `duplicate-guid:${chave}`,
      kind: "duplicate-guid",
      severity: "warning",
      params: {
        guid: grupo[0].dllGuid ?? grupo[0].guid!,
        names: grupo.map((m) => `${m.id} (${m.version ?? "?"})`).join(", "),
        older: maisVelho.id
      },
      paths: grupo.map((m) => rel(clientRoot, caminho(m))),
      // Só conserta sozinho quando dá pra saber qual é a sobra: versões
      // diferentes e legíveis. Senão a escolha é da pessoa.
      acoes: diferentes ? [{ tipo: "quarentena", caminho: caminho(maisVelho), motivo: "duplicate-guid" }] : undefined
    });
  }

  // --- client do SPT de outra versão ---
  // Quem extrai o 5.0 por cima do 4.x fica com os dois clients na pasta, e o
  // antigo é inofensivo (o BepInEx novo ignora): basta um deles ser do servidor.
  const cores = SPT_CORE_DLLS.map((partes) => path.join(p.plugins, ...partes))
    .map((dll) => ({ dll, versao: existe(dll) ? lerVersao(readExeProductVersion(dll))?.join(".") : undefined }))
    .filter((c) => c.versao);
  const doServidor = lerVersao(detectSptSemver(clientRoot, serverRoot))?.join(".");
  if (cores.length > 0 && doServidor && !cores.some((c) => c.versao === doServidor)) {
    problemas.push({
      id: "spt-core-mismatch",
      kind: "spt-core-mismatch",
      severity: "error",
      params: { core: cores[0].versao!, server: doServidor },
      paths: [rel(clientRoot, cores[0].dll)]
    });
  }

  // --- mod de client feito pra outro SPT ---
  // A mesma conferência que o SPT faz ao abrir o jogo (ver efeitoNoClient), DLL
  // por DLL. A lista de mods só olha o principal de cada pasta, e basta um
  // auxiliar velho esquecido ali pro jogo não abrir.
  const fecham: string[] = [];
  const modsQueFecham = new Set<string>();
  const ignorados: string[] = [];
  for (const e of listar(p.plugins)) {
    if (isProtectedClientEntry(e.name)) continue;
    const dlls = dllsDe(path.join(p.plugins, e.name), Infinity, Infinity).map((dll) => {
      const alvo = alvoDoDll(dll);
      return { dll, alvo, efeito: efeitoNoClient(alvo, doServidor) };
    });
    for (const { dll, alvo, efeito } of dlls) {
      if (efeito !== "game-exits") continue;
      modsQueFecham.add(e.name);
      fecham.push(`${rel(clientRoot, dll)} (SPT ${alvo.sptVersion})`);
    }
    // Pulado só se nada do mod serve neste SPT: um pacote pode trazer os dois plugins.
    const algumServe = dlls.some((d) => d.alvo.clientLoader && !d.efeito);
    if (!algumServe && dlls.some((d) => d.efeito === "ignored")) ignorados.push(rel(clientRoot, path.join(p.plugins, e.name)));
  }
  if (fecham.length > 0) {
    problemas.push({
      id: "client-game-exits",
      kind: "client-game-exits",
      severity: "error",
      params: { count: String(modsQueFecham.size), version: doServidor! },
      paths: fecham
    });
  }
  if (ignorados.length > 0) {
    problemas.push({
      id: "client-ignored",
      kind: "client-ignored",
      severity: "warning",
      params: { count: String(ignorados.length), version: doServidor! },
      paths: ignorados
    });
  }

  return problemas;
}

/** Pra que SPT o DLL foi compilado. Vazio quando não é .NET (biblioteca nativa) ou não dá pra ler. */
function alvoDoDll(dll: string): ReturnType<typeof alvoDoPlugin> {
  try {
    return alvoDoPlugin(lerAssembly(fs.readFileSync(dll))?.referencias ?? []);
  } catch {
    return {};
  }
}

function compararVersoes(a: string | undefined, b: string | undefined): number {
  const va = lerVersao(a);
  const vb = lerVersao(b);
  if (!va || !vb) return 0;
  for (let i = 0; i < 3; i++) if (va[i] !== vb[i]) return va[i] < vb[i] ? -1 : 1;
  return 0;
}

// ---------------- quarentena ----------------

export interface ItemQuarentena {
  id: string;
  name: string;
  /** Onde estava (absoluto) e relativo à raiz do jogo, pra mostrar. */
  original: string;
  originalRel: string;
  motivo: ProblemKind | "manual";
  quando: string;
}

function pastaQuarentena(clientRoot: string): string {
  return path.join(getMetaDir(clientRoot), "quarantine");
}

/** Move mesmo entre discos (rename falha com EXDEV aí). */
function moverSeguro(de: string, para: string) {
  fs.mkdirSync(path.dirname(para), { recursive: true });
  try {
    fs.renameSync(de, para);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    fs.cpSync(de, para, { recursive: true });
    fs.rmSync(de, { recursive: true, force: true });
  }
}

export function quarentenar(clientRoot: string, alvo: string, motivo: ItemQuarentena["motivo"]): ItemQuarentena {
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 7)}`;
  const pasta = path.join(pastaQuarentena(clientRoot), id);
  const nome = path.basename(alvo);
  const item: ItemQuarentena = {
    id,
    name: nome,
    original: alvo,
    originalRel: rel(clientRoot, alvo),
    motivo,
    quando: new Date().toISOString()
  };
  fs.mkdirSync(pasta, { recursive: true });
  // Grava a ficha ANTES de mover: se o mover falhar, a pasta vazia sai abaixo;
  // se a ficha falhasse depois, o item ficaria preso sem saber de onde veio.
  fs.writeFileSync(path.join(pasta, "info.json"), JSON.stringify(item, null, 2), "utf-8");
  try {
    moverSeguro(alvo, path.join(pasta, "item", nome));
  } catch (err) {
    fs.rmSync(pasta, { recursive: true, force: true });
    throw err;
  }
  return item;
}

export function listQuarantine(clientRoot: string): ItemQuarentena[] {
  const base = pastaQuarentena(clientRoot);
  const out: ItemQuarentena[] = [];
  for (const e of listar(base)) {
    if (!e.isDirectory()) continue;
    try {
      const info = JSON.parse(fs.readFileSync(path.join(base, e.name, "info.json"), "utf-8"));
      if (info?.id === e.name && typeof info.original === "string" && existe(path.join(base, e.name, "item", info.name))) {
        out.push(info);
      }
    } catch {
      // ficha quebrada: não lista (e não apaga sozinho)
    }
  }
  return out.sort((a, b) => b.quando.localeCompare(a.quando));
}

export function restoreQuarantine(clientRoot: string, id: string): { success: boolean; message: string } {
  const item = listQuarantine(clientRoot).find((i) => i.id === id);
  if (!item) return { success: false, message: "Quarantined item not found." };
  if (existe(item.original)) {
    return { success: false, message: `Can't restore "${item.name}": something already exists at ${item.originalRel}.` };
  }
  const pasta = path.join(pastaQuarentena(clientRoot), id);
  try {
    moverSeguro(path.join(pasta, "item", item.name), item.original);
    fs.rmSync(pasta, { recursive: true, force: true });
  } catch (err) {
    return { success: false, message: `Couldn't restore "${item.name}": ${(err as Error).message}` };
  }
  return { success: true, message: `"${item.name}" restored to ${item.originalRel}.` };
}

export function emptyQuarantine(clientRoot: string, id?: string): { success: boolean; removed: number } {
  let removed = 0;
  for (const item of listQuarantine(clientRoot)) {
    if (id && item.id !== id) continue;
    try {
      fs.rmSync(path.join(pastaQuarentena(clientRoot), item.id), { recursive: true, force: true });
      removed++;
    } catch {
      // em uso: fica
    }
  }
  return { success: true, removed };
}

// ---------------- reparo ----------------

/** No aninhado, a última ação é sempre a pasta de fora. */
function acaoExterna(problema: Problema): string {
  const ultima = problema.acoes?.[problema.acoes.length - 1];
  return ultima && ultima.tipo === "quarentena" ? ultima.caminho : "";
}

export interface ResultadoReparo {
  success: boolean;
  /** Quantas ações deram certo, e o primeiro erro, se houve. */
  done: number;
  error?: string;
}

/**
 * Aplica o conserto de UM problema, recalculado aqui (ver o topo do arquivo).
 * Ações que dão errado param o conserto daquele problema; as já feitas ficam.
 */
export function repairProblem(clientRoot: string, serverRoot: string, id: string): ResultadoReparo {
  const problema = checkInstallation(clientRoot, serverRoot).find((x) => x.id === id);
  if (!problema) return { success: false, done: 0, error: "This problem isn't there anymore. Run the check again." };
  if (!problema.acoes?.length) return { success: false, done: 0, error: "This problem has no automatic fix." };
  let done = 0;
  for (const acao of problema.acoes) {
    try {
      if (acao.tipo === "mover") {
        if (!existe(acao.de)) continue;
        if (existe(acao.para)) {
          quarentenar(clientRoot, acao.de, problema.kind);
        } else {
          moverSeguro(acao.de, acao.para);
        }
      } else if (acao.tipo === "quarentena") {
        if (!existe(acao.caminho)) continue;
        // A pasta de fora de um mod aninhado: vazia, é apagada (não há o que
        // restaurar); com arquivo, fica (pode ser a metade client do pacote).
        if (problema.kind === "nested-too-deep" && path.resolve(acao.caminho) === path.resolve(acaoExterna(problema))) {
          if (!temConteudo(acao.caminho)) fs.rmSync(acao.caminho, { recursive: true, force: true });
        } else {
          quarentenar(clientRoot, acao.caminho, acao.motivo);
        }
      } else {
        fs.rmSync(acao.caminho, { recursive: true, force: true });
      }
      done++;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      return {
        success: false,
        done,
        error: `Couldn't finish the fix: a file is in use (${code || (err as Error).message}). Close the game and the SPT server, then try again.`
      };
    }
  }
  return { success: true, done };
}
