import fs from "fs";
import os from "os";
import { DownloadCache } from "./downloadCache";
import { QueueError, type QueueTask } from "./downloadQueue";
import path from "path";
import { readExeProductVersion } from "./peVersion";
import { httpFetch } from "./http";
import { lerVersao, satisfaz, quaseSatisfaz } from "./semver";
import { DEFAULT_SOURCE_KEY, getSourceByKey, type ModSource } from "./sources";
import { lerAssembly, type AssemblyLido, type Referencia } from "./dotnet";
import AdmZip from "adm-zip";
import Seven from "node-7z";
import { path7za } from "7zip-bin";
import { createExtractorFromFile } from "node-unrar-js";
import { ClientLoader, ClientSptEffect, ModInfo, ModType, RegistryEntry, ModListComparison } from "./types";

/**
 * Lê a versão do SPT a partir de SPT_Data/Server/configs/core.json — é o mesmo arquivo
 * que o pipeline oficial do SPT usa pra validar compatibilidade, então é uma fonte confiável.
 * Best-effort: se o arquivo não existir ou o formato mudar numa versão futura, retorna undefined
 * em vez de quebrar o resto do app.
 */
// A estrutura de pastas do SPT varia entre versões e formas de instalar —
// às vezes tem uma pasta "Server" no meio do caminho, às vezes não; às vezes
// tem uma pasta extra com o mesmo nome do SPT (dependendo de como o release
// foi extraído). Em vez de chutar um caminho fixo (e continuar errando pra
// instalações diferentes da nossa), procura o core.json de verdade dentro da
// instância — pulando pastas pesadas (user/mods, BepInEx, database) que não
// têm esse arquivo e só deixariam a busca lenta à toa. A pasta "database"
// também é onde mora um OUTRO core.json (de bots), que não é o que queremos.
function findCoreJson(sptPath: string): any | undefined {
  const IGNORED_DIRS = new Set(["user", "bepinex", "database", "node_modules", ".git"]);
  const MAX_DEPTH = 5;

  function tryReadCore(corePath: string): any | undefined {
    try {
      return JSON.parse(fs.readFileSync(corePath, "utf-8"));
    } catch {
      return undefined;
    }
  }

  function search(dir: string, depth: number): any | undefined {
    if (depth > MAX_DEPTH) return undefined;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }

    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase() === "core.json") {
        const result = tryReadCore(path.join(dir, entry.name));
        if (result) return result;
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name.toLowerCase())) {
        const result = search(path.join(dir, entry.name), depth + 1);
        if (result) return result;
      }
    }
    return undefined;
  }

  return search(sptPath, 0);
}

export function detectSptVersion(sptPath: string): string | undefined {
  const core = findCoreJson(sptPath);
  if (!core) return undefined;
  if (typeof core.sptVersion === "string") return `SPT ${core.sptVersion}`;
  if (typeof core.akiVersion === "string") return `SPT ${core.akiVersion}`;
  // A partir do SPT 4.0, o core.json não guarda mais a versão do SPT em si —
  // só a versão do Tarkov com que ele é compatível. Não é a mesma informação,
  // mas é a melhor pista disponível nesse arquivo, então mostra com o rótulo
  // certo em vez de apresentar como se fosse a versão do SPT.
  if (typeof core.compatibleTarkovVersion === "string") return `Tarkov ${core.compatibleTarkovVersion}`;
  return undefined;
}

// Versão "crua" (sem rótulo, sem fallback pra versão do Tarkov) — pra uso
// funcional, tipo mandar pra API do Forge, que espera um semver de verdade
// (ex: "3.11.5") e não entenderia "Tarkov 0.16.9.40087". Em instalações
// SPT 4.0+ que não expõem mais esse campo, retorna undefined de propósito —
// melhor pedir pro usuário informar do que mandar algo errado pro Forge.
export function detectSptSemver(sptPath: string, serverRoot?: string): string | undefined {
  const core = findCoreJson(sptPath);
  if (typeof core?.sptVersion === "string") return core.sptVersion;
  if (typeof core?.akiVersion === "string") return core.akiVersion;

  // SPT 4.0+ tirou a versão do core.json — sobrou só a versão do Tarkov, que é
  // outra coisa. O executável do servidor, porém, carrega a versão real no
  // metadata do PE (ProductVersion "4.1.2-RELEASE+cf04a11..."), então é de lá
  // que ela sai daqui em diante.
  //
  // A raiz do servidor vem primeiro porque é diferente da raiz do jogo em
  // instalação dividida — que é justamente o layout padrão do 4.1.
  for (const root of [serverRoot, sptPath]) {
    if (!root) continue;
    for (const exe of SERVER_EXE_CANDIDATES) {
      const version = readExeProductVersion(path.join(root, exe));
      if (version) return version;
    }
  }
  // Servidor nativo de Linux: o executável é ELF, sem bloco de versão do
  // Windows. Os assemblies .NET ao lado dele têm.
  for (const root of [serverRoot, sptPath]) {
    if (!root) continue;
    for (const dll of SERVER_VERSION_DLLS) {
      const version = readExeProductVersion(path.join(root, dll));
      if (version) return version;
    }
  }
  return undefined;
}

/**
 * Extrai .zip, .7z ou .rar pra uma pasta de destino.
 * .zip usa adm-zip (puro JS, sem binário externo).
 * .7z usa o binário 7za empacotado via 7zip-bin, através do node-7z.
 * .rar usa node-unrar-js (WASM da biblioteca oficial unrar, sem binário externo).
 */
// Detecta entrada de arquivo tentando escapar da pasta de destino ("zip slip") — ex:
// uma entrada chamada "../../../Windows/System32/evil.dll", ou um caminho absoluto tipo
// "C:\Windows\evil.dll". Normaliza barra invertida pra barra normal antes de checar, pra
// pegar os dois estilos de caminho independente de qual SO gerou o arquivo.
function isDangerousEntryPath(entryPath: string): boolean {
  const normalized = entryPath.replace(/\\/g, "/");
  if (path.isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized)) return true;
  return normalized.split("/").some((segment) => segment === "..");
}

/**
 * Confere a lista de entradas de um arquivo ANTES de extrair de verdade — nunca depois.
 * Um mod malicioso (ou um arquivo corrompido/adulterado) poderia, em tese, tentar gravar
 * fora da pasta temporária de extração. .zip já vem protegido pela própria lib (AdmZip
 * normaliza e trava cada caminho dentro do destino). Pra .7z e .rar, que não têm essa
 * garantia embutida confirmada, listamos as entradas sem extrair e recusamos o arquivo
 * inteiro se achar qualquer uma suspeita — melhor rejeitar tudo do que extrair parcial ou
 * tentar "consertar" nomes de arquivo sozinho.
 */
async function validateArchiveEntries(archivePath: string, formato?: ArchiveFormat): Promise<void> {
  const ext = formato ?? (path.extname(archivePath).toLowerCase() as ArchiveFormat);

  // .zip grande é extraído pelo 7za (ver extractArchive), então perde a sanitização
  // do AdmZip — precisa passar pela mesma validação de entradas do .7z.
  const zipHandledBySevenZip =
    ext === ".zip" && fs.existsSync(archivePath) && fs.statSync(archivePath).size >= LARGE_ARCHIVE_THRESHOLD_BYTES;

  if (ext === ".7z" || zipHandledBySevenZip) {
    await validateWithSevenZipList(archivePath, ext);
    return;
  }

  if (ext === ".rar") {
    const extractor = await createExtractorFromFile({ filepath: archivePath });
    const { fileHeaders } = extractor.getFileList();
    for (const header of fileHeaders) {
      if (isDangerousEntryPath(header.name)) {
        throw new Error(`File rejected for security reasons: suspicious entry in the .rar ("${header.name}").`);
      }
    }
    return;
  }

  // .zip: a própria AdmZip já sanitiza cada caminho contra o destino antes de gravar
  // (confirmado na versão instalada) — não precisa de checagem adicional aqui.
}

async function validateWithSevenZipList(archivePath: string, ext: string): Promise<void> {
  const entries: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const stream = Seven.list(archivePath, { $bin: sevenZipBinary() });
    stream.on("data", (data: any) => {
      if (data?.file) entries.push(data.file);
    });
    stream.on("end", () => resolve());
    stream.on("error", (err: Error) => reject(explainSevenZipError(err)));
  });
  const dangerous = entries.find(isDangerousEntryPath);
  if (dangerous) {
    throw new Error(`File rejected for security reasons: suspicious entry in the ${ext} ("${dangerous}").`);
  }
}

export type ArchiveFormat = ".zip" | ".7z" | ".rar";

/**
 * O formato de VERDADE do arquivo, pelos primeiros bytes — não pela extensão.
 *
 * A extensão mente com frequência: link de download sem nome de arquivo cai no
 * ".zip" padrão, e autor que renomeia um .7z pra .zip existe. Foi o caso do
 * "ADM-ZIP: Invalid or unsupported zip format. No END header found" relatado
 * com o Couturier: abrir um .7z (ou um download cortado) como .zip.
 *
 * Também pega a página HTML que alguns servidores devolvem no lugar do arquivo
 * (erro, login, Cloudflare), que antes virava o mesmo erro incompreensível.
 */
export function detectArchiveFormat(archivePath: string): ArchiveFormat | "html" | "empty" | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(archivePath, "r");
    const buf = Buffer.alloc(512);
    const lidos = fs.readSync(fd, buf, 0, buf.length, 0);
    if (lidos === 0) return "empty";
    const b = buf.subarray(0, lidos);
    if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07)) return ".zip";
    if (b.length >= 6 && b.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))) return ".7z";
    if (b.length >= 6 && b.subarray(0, 6).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]))) return ".rar";
    const texto = b.toString("utf-8").trimStart().toLowerCase();
    if (texto.startsWith("<!doctype html") || texto.startsWith("<html") || texto.startsWith("<head") || texto.startsWith("<?xml")) {
      return "html";
    }
    // Zip autoextraível ou com lixo na frente: o diretório central fica no fim,
    // então ainda pode abrir. A extensão decide.
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Acima disso o AdmZip não dá conta (limite de 2 GiB de buffer do Node); a margem
// evita chegar perto do teto por causa de overhead interno.
const LARGE_ARCHIVE_THRESHOLD_BYTES = 1_500_000_000;

let sevenZipExecutavel: string | undefined;

function sevenZipBinary(): string {
  const original = resolveUnpackedBinaryPath(path7za);
  if (process.platform === "win32") return original;
  if (sevenZipExecutavel) return sevenZipExecutavel;
  // Linux: o 7za pode chegar sem permissão de execução (pacote montado no
  // Windows, que não guarda esse bit), e dentro do AppImage o arquivo é só
  // leitura. Nesse caso usa uma cópia executável na pasta temporária.
  try {
    fs.accessSync(original, fs.constants.X_OK);
    sevenZipExecutavel = original;
  } catch {
    try {
      const copia = path.join(os.tmpdir(), "spt-mod-manager-7za");
      fs.copyFileSync(original, copia);
      fs.chmodSync(copia, 0o755);
      sevenZipExecutavel = copia;
    } catch {
      return original;
    }
  }
  return sevenZipExecutavel;
}

/** O 7za.exe está onde deveria? Falta quando o app roda de dentro de um .zip/.rar sem extrair. */
export function sevenZipAvailable(): boolean {
  try {
    return fs.existsSync(sevenZipBinary());
  } catch {
    return false;
  }
}

export const SEVEN_ZIP_MISSING_MESSAGE =
  "The bundled 7-Zip helper (7za.exe) is missing. This happens when the app is run from inside a .zip/.rar without extracting it first, or when an antivirus quarantined the file. Extract the whole SPT Mod Manager folder (or use the installer) and try again.";

/**
 * "spawn ...\7za.exe ENOENT" não diz nada pra ninguém. Era o relato de quem
 * abriu o app direto de dentro do .rar: o WinRAR extrai só o .exe pra uma pasta
 * temporária, e o 7za.exe (que mora em resources\app.asar.unpacked) não vem junto.
 */
function explainSevenZipError(err: Error): Error {
  const msg = err?.message ?? String(err);
  if (/ENOENT/.test(msg) && /7za/i.test(msg)) return new Error(SEVEN_ZIP_MISSING_MESSAGE);
  if (!sevenZipAvailable()) return new Error(SEVEN_ZIP_MISSING_MESSAGE);
  return err;
}

function extractWithSevenZip(archivePath: string, destDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = Seven.extractFull(archivePath, destDir, { $bin: sevenZipBinary() });
    stream.on("end", () => resolve());
    stream.on("error", (err: Error) => reject(explainSevenZipError(err)));
  });
}

export const DAMAGED_ARCHIVE_MESSAGE =
  "The archive is damaged or incomplete, so it can't be opened. Download it again; if it keeps failing, the file on the mod page itself may be broken.";

export async function extractArchive(archivePath: string, destDir: string): Promise<void> {
  const porExtensao = path.extname(archivePath).toLowerCase();
  const detectado = detectArchiveFormat(archivePath);
  if (detectado === "empty") throw new Error("The downloaded file is empty. Download it again.");
  if (detectado === "html") {
    throw new Error("The server sent a web page instead of the mod file. Try again later, or download it from the mod page in your browser.");
  }
  const ext: string = detectado ?? porExtensao;
  await validateArchiveEntries(archivePath, ext as ArchiveFormat);

  if (ext === ".zip") {
    // AdmZip carrega o arquivo inteiro na memória (readFileSync), e o Node recusa
    // buffer acima de 2 GiB — mods de conteúdo passam disso com folga. Acima do
    // limite usamos o 7za, que também abre .zip e trabalha em streaming.
    if (fs.statSync(archivePath).size >= LARGE_ARCHIVE_THRESHOLD_BYTES) {
      return extractWithSevenZip(archivePath, destDir);
    }
    try {
      const zip = new AdmZip(archivePath);
      zip.extractAllTo(destDir, true);
      return;
    } catch (errAdm) {
      // O AdmZip é exigente: zip64, comentário no fim, lixo depois do diretório
      // central ou zip gerado por ferramenta fora do padrão fazem ele desistir
      // ("No END header found") onde o 7-Zip abre sem reclamar. Tenta pelo 7za,
      // passando antes pela mesma conferência de entradas do .7z — aqui não há
      // a sanitização do AdmZip pra proteger.
      try {
        await validateWithSevenZipList(archivePath, ".zip");
        await extractWithSevenZip(archivePath, destDir);
        return;
      } catch (err7) {
        const m = err7 instanceof Error ? err7.message : String(err7);
        if (m === SEVEN_ZIP_MISSING_MESSAGE || m.startsWith("File rejected for security reasons")) throw err7;
        throw new Error(`${DAMAGED_ARCHIVE_MESSAGE} (${errAdm instanceof Error ? errAdm.message : String(errAdm)})`);
      }
    }
  }

  if (ext === ".7z") {
    try {
      return await extractWithSevenZip(archivePath, destDir);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      if (m === SEVEN_ZIP_MISSING_MESSAGE) throw err;
      throw new Error(`${DAMAGED_ARCHIVE_MESSAGE} (${m})`);
    }
  }

  if (ext === ".rar") {
    const extractor = await createExtractorFromFile({ filepath: archivePath, targetPath: destDir });
    // A extração é "lazy" (generator) — precisa iterar pra realmente escrever os arquivos em disco.
    const { files } = extractor.extract();
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for (const _file of files) {
      // só percorrendo pra forçar a extração de cada entrada
    }
    return;
  }

  throw new Error(`Unsupported archive format: ${porExtensao}. Use .zip, .7z, or .rar.`);
}

/**
 * Quando empacotado, o app roda de dentro de um arquivo .asar — mas um binário (.exe)
 * não pode ser executado de dentro do asar, porque ele não existe ali como um arquivo
 * de verdade em disco (é só uma entrada virtual dentro do arquivo empacotado). O
 * electron-builder foi configurado (via "asarUnpack" no package.json) pra copiar o
 * 7za.exe pra fora do asar, numa pasta irmã "app.asar.unpacked" — só que o pacote
 * 7zip-bin calcula o caminho do binário relativo ao seu próprio __dirname, que continua
 * apontando pra dentro do .asar. Essa função corrige isso na hora de spawnar. Em modo
 * dev (sem asar) o caminho não contém ".asar" e a função não faz nada.
 */
function resolveUnpackedBinaryPath(binPath: string): string {
  const asarSegment = `.asar${path.sep}`;
  if (binPath.includes(asarSegment)) {
    return binPath.replace(asarSegment, `.asar.unpacked${path.sep}`);
  }
  return binPath;
}

// --- Pastas relevantes dentro de uma instância SPT ---
const SERVER_MODS_DIR = ["user", "mods"];
const SERVER_MODS_DISABLED_DIR = ["user", "mods.disabled"];
const CLIENT_PLUGINS_DIR = ["BepInEx", "plugins"];
const CLIENT_PLUGINS_DISABLED_DIR = ["BepInEx", "plugins.disabled"];
// Prepatchers rodam ANTES do jogo carregar e ficam fora de plugins/. Um mod pode ter as
// duas partes (ex: Wedge traz Wedge.Client.dll em plugins/ e Wedge.Prepatch.dll em
// patchers/), e desabilitar só o plugin deixava o patcher ativo — pior que não desabilitar,
// porque o mod fica meio ligado.
const CLIENT_PATCHERS_DIR = ["BepInEx", "patchers"];
/**
 * Prepatchers de mod de SERVIDOR (SPT 4.x): user/patchers/<GUID do mod>/<algo>.json.
 * O servidor percorre TODA pasta daqui antes de carregar qualquer mod, e uma
 * pasta sem .json derruba ele ("Failed to locate an enum prepatch JSON file
 * for mod"). Ver SPTarkov.Server/Modding/ModLoader.cs (LoadPrepatchesForPrepatchPass).
 */
export const SERVER_PATCHERS_DIR = ["user", "patchers"];
const CLIENT_PATCHERS_DISABLED_DIR = ["BepInEx", "patchers.disabled"];

/**
 * Arquivos/pastas que pertencem ao próprio SPT (não são mods) mas moram dentro de
 * BepInEx/plugins — o mesmo diretório onde os client mods ficam. O scanner do Manager
 * NUNCA pode listar, alternar ou remover essas entradas, nem que o usuário selecione
 * "tudo" e mande remover: fazer isso quebra a instalação inteira da SPT (foi exatamente
 * o que aconteceu removendo "spt/spt-core.dll"). Se a SPT algum dia renomear esses
 * arquivos, o certo é ampliar esta lista — errar pro lado de "não mexer".
 *
 * Renomeou no 5.0: a pasta virou "sptushonka", e o prepatcher também mudou de nome.
 * Sem eles aqui, o núcleo do SPT 5 aparecia como um mod qualquer na lista.
 */
const PROTECTED_CLIENT_PLUGIN_NAMES = new Set(["spt", "spt-core.dll", "sptushonka"]);
/** O mesmo, em BepInEx/patchers: o prepatcher do SPT (4.x e 5.x). */
const PROTECTED_CLIENT_PATCHER_NAMES = new Set(["spt-prepatch.dll", "sptushonka-prepatch.dll"]);
/** DLL principal do client do SPT, que diz de que versão ele é: 5.x e 4.x. */
export const SPT_CORE_DLLS = [
  ["sptushonka", "SPTushonka.Core.dll"],
  ["spt", "spt-core.dll"]
];

/**
 * Muitos client mods se instalam como "plugins/Mod.dll" + "plugins/Mod/" (a pasta com
 * config, assets, etc). A pasta não é um mod — é dado do plugin. Sem isso, ela aparecia
 * como uma segunda entrada com o mesmo nome e sem metadado nenhum, poluindo a lista e
 * a modlist exportada.
 */
function listCompanionFolderNames(dir: string): Set<string> {
  if (!fs.existsSync(dir)) return new Set();
  const looseDllBases = new Set<string>();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".dll")) {
      looseDllBases.add(entry.name.slice(0, -4).toLowerCase());
    }
  }
  return looseDllBases;
}

/**
 * Arquivos em BepInEx/patchers que pertencem a um mod client.
 *
 * Duas fontes, nessa ordem:
 *  1. o manifesto — quando o mod foi instalado pelo app, sabemos exatamente quais
 *     arquivos vieram com ele;
 *  2. o nome — pra mods instalados por fora, um patcher costuma se chamar
 *     "<NomeDoMod>.Prepatch.dll", "<NomeDoMod>.Patcher.dll" ou só "<NomeDoMod>.dll".
 *
 * A regra por nome exige limite de palavra: "Wedge" casa com "Wedge.Prepatch.dll", mas
 * NÃO com "WedgeExtras.dll" — mover o patcher de outro mod quebraria esse outro mod.
 */
function findRelatedPatcherFiles(dir: string, modId: string, manifestFiles: string[] = []): string[] {
  if (!fs.existsSync(dir)) return [];
  const modBase = modId.replace(/\.dll$/i, "").toLowerCase();
  if (!modBase) return [];

  const fromManifest = new Set(
    manifestFiles
      .filter((f) => f.toLowerCase().includes("bepinex/patchers/"))
      .map((f) => path.basename(f).toLowerCase())
  );

  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => {
      const lower = entry.name.toLowerCase();
      if (PROTECTED_CLIENT_PATCHER_NAMES.has(lower)) return false; // é do SPT, nunca de um mod
      if (fromManifest.has(lower)) return true;
      const base = lower.replace(/\.dll$/i, "");
      if (base === modBase) return true;
      // limite de palavra: o caractere logo após o nome do mod não pode ser letra/número
      return base.startsWith(modBase) && !/[a-z0-9]/.test(base.charAt(modBase.length));
    })
    .map((entry) => path.join(dir, entry.name));
}

export function isProtectedClientEntry(name: string): boolean {
  return PROTECTED_CLIENT_PLUGIN_NAMES.has(name.toLowerCase());
}

/**
 * Um caminho relativo (dentro do arquivo do mod) que cairia em cima do núcleo do client
 * da SPT — "BepInEx/plugins/spt/...", "BepInEx/plugins/sptushonka/..." (5.0) ou o
 * prepatcher dela em "BepInEx/patchers".
 *
 * Alguns mods empacotam a árvore inteira da SPT junto, incluindo uma cópia (geralmente
 * mais antiga) desses arquivos. Sem essa checagem, instalar um mod desses sobrescrevia o
 * core do usuário e o jogo passava a acusar
 * "spt-core.dll file version doesn't match what was expected".
 *
 * Isso é diferente da proteção que já existia: aquela impede LISTAR e REMOVER o core;
 * esta impede SOBRESCREVER durante a instalação.
 */
export function isProtectedInstancePath(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);
  const bepinex = parts.indexOf("bepinex");
  if (bepinex === -1) return false;
  const [pasta, nome] = [parts[bepinex + 1], parts[bepinex + 2]];
  if (nome === undefined) return false;
  return (
    (pasta === "plugins" && PROTECTED_CLIENT_PLUGIN_NAMES.has(nome)) ||
    (pasta === "patchers" && PROTECTED_CLIENT_PATCHER_NAMES.has(nome))
  );
}

function p(sptPath: string, parts: string[]): string {
  return path.join(sptPath, ...parts);
}

function ensureDir(dirPath: string) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/**
 * Lê version/author do package.json do mod, quando existe. É best-effort:
 * client mods (BepInEx) raramente têm isso, então retorna vazio sem erro nesses casos.
 */
/* --------------------------------------------------------------------------
 * Leitura de metadados do mod.
 *
 * Mods do SPT 3.x traziam package.json com name/version/author. No SPT 4.0 os
 * mods viraram assemblies .NET e essa informação passou a morar DENTRO da DLL,
 * na classe de metadados do mod (ModMetadata / BepInPlugin), gravada como
 * strings UTF-16 no assembly:
 *
 *   "com.toha3673.unbreakablekeys"  <- GUID
 *   "Unbreakable Keys"              <- nome
 *   "Toha3673"                      <- autor
 *   "2.0.0"                         <- versão do mod
 *   "~4.0.0"                        <- versão do SPT suportada
 *
 * Importante: NÃO dá pra usar o AssemblyVersion/FileVersion do PE aqui. Num mod
 * real conferido, o assembly dizia 0.0.1.0 enquanto a versão publicada era 2.0.0
 * — o autor simplesmente não versiona o assembly. O valor que vale é o declarado
 * na classe de metadados.
 * ------------------------------------------------------------------------ */

export interface ForgeInstallInfo {
  /** Id numérico na fonte. É ele que liga o instalado ao catálogo sem depender
   *  de checagem de atualização — e ele existe sempre, ao contrário do guid. */
  id?: number;
  name?: string;
  author?: string;
  version?: string;
  guid?: string;
  /**
   * O que já estava instalado deste mesmo mod, quando isto é uma ATUALIZAÇÃO.
   *
   * Sem essa informação, instalar por cima é escrever às cegas, e dois problemas
   * relatados vinham daí: um mod desabilitado voltava habilitado (a instalação
   * sempre grava nas pastas de ativos), e um mod que mudou o nome da pasta entre
   * versões ficava instalado DUAS VEZES, com a pasta antiga intacta ao lado da
   * nova — o servidor carrega as duas e o usuário culpa o mod.
   */
  previous?: { id: string; type: ModType; enabled: boolean }[];
}

export interface ModDependency {
  guid: string;
  /** Faixa de versão exigida ("~3.0"). Sempre presente: é o que distingue uma
   *  dependência de uma incompatibilidade no bloco de valores — ver o parser. */
  constraint: string;
}

export interface DllModMetadata {
  guid?: string;
  name?: string;
  author?: string;
  version?: string;
  sptVersion?: string;
  /** Mods que este exige, com a faixa de versão de cada um. */
  dependencies?: ModDependency[];
  /** Mods com os quais este declara não conviver. Só GUID, sem faixa. */
  incompatibilities?: string[];
  /**
   * Client: dependências marcadas como SoftDependency — o mod funciona sem
   * elas, então nunca devem virar aviso de "faltando". Guardadas separado
   * porque servem pra outra coisa: explicar integração entre mods.
   */
  optionalDependencies?: string[];
  /** Client: pra que geração do SPT este plugin foi compilado. Ver ClientLoader. */
  clientLoader?: ClientLoader;
}

/**
 * Rótulo do ModMetadata no SPT 4.1: ", Name = ", "ModGuid = ". O nome do campo
 * é capturado pra sabermos QUAIS campos o mod declarou e em que ordem — e a
 * ordem importa por um motivo só, mas decisivo: se Incompatibilities vem antes
 * de ModDependencies, os GUIDs soltos do bloco de valores são incompatibilidade.
 */
const DLL_ROTULO_RE = /^,?\s*([A-Za-z][A-Za-z0-9]*)\s*=\s*$/;
const DLL_ABERTURA_RE = /^\s*\{\s*$/;

const DLL_VERSION_RE = /^\d+\.\d+(\.\d+)?(\.\d+)?$/;
const DLL_CONSTRAINT_RE = /^[~^>=<]/;
const DLL_GUID_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_-]+){1,4}$/i;

// Extrai strings UTF-16LE imprimíveis — é assim que o .NET guarda literais de
// código no heap #US, e é onde os metadados do mod acabam.
function extractUtf16Strings(buffer: Buffer, minLen = 3, maxLen = 120): string[] {
  const out: string[] = [];
  let current: number[] = [];
  for (let i = 0; i + 1 < buffer.length; i += 2) {
    const lo = buffer[i];
    const printable = buffer[i + 1] === 0 && lo >= 0x20 && lo <= 0x7e;
    if (printable) {
      current.push(lo);
      if (current.length > maxLen) current = [];
    } else {
      if (current.length >= minLen) out.push(Buffer.from(current).toString("latin1"));
      current = [];
    }
  }
  if (current.length >= minLen) out.push(Buffer.from(current).toString("latin1"));
  return out;
}

const DLL_LICENSE_RE = /^(MIT|ISC|Apache|GPL|LGPL|AGPL|BSD|MPL|Unlicense|CC0|WTFPL|Zlib|Proprietary)[-\s0-9.]*$/i;

// Extrai strings ASCII/UTF-8 — é onde ficam os argumentos de atributo (heap #Blob),
// usados pelo BepInPlugin dos client mods.
function extractAsciiStrings(buffer: Buffer, minLen = 3, maxLen = 120): string[] {
  const out: string[] = [];
  let current: number[] = [];
  for (let i = 0; i < buffer.length; i++) {
    const byte = buffer[i];
    if (byte >= 0x20 && byte <= 0x7e) {
      current.push(byte);
      if (current.length > maxLen) current = [];
    } else {
      if (current.length >= minLen) out.push(Buffer.from(current).toString("latin1"));
      current = [];
    }
  }
  if (current.length >= minLen) out.push(Buffer.from(current).toString("latin1"));
  return out;
}

function looksLikeModGuid(value: string): boolean {
  if (!DLL_GUID_RE.test(value)) return false;
  if (/^(system|microsoft|mscorlib|netstandard|newtonsoft|unityengine|bepinex|comfort|eft)\./i.test(value)) return false;
  if (/\.(dll|exe|json|jsonc|md|txt|cs|pdb|png|cfg)$/i.test(value)) return false;
  return true;
}

// Nome plausível de mod — rejeita strings vizinhas que claramente NÃO são nome
// (mensagem de log, campo do VS_VERSION_INFO, caminho, frase).
function looksLikeModName(value: string): boolean {
  if (!value || value.length > 60) return false;
  if (/[[\]{}<>:;/\\|=]/.test(value)) return false;
  if (value.trim().split(/\s+/).length > 6) return false;
  if (/\.(dll|exe|json|jsonc|md|txt|cs|pdb|png|cfg)$/i.test(value)) return false;
  if (/^(InternalName|ProductName|FileDescription|CompanyName|OriginalFilename|LegalCopyright|FileVersion|ProductVersion|Assembly Version|Translation|VarFileInfo|StringFileInfo|VS_VERSION_INFO|ModMetadata|AllowMultiple)$/i.test(value)) return false;
  return /[a-zA-Z]/.test(value);
}

/**
 * Server mod. Existem DOIS layouts, e o parser tem que ler os dois.
 *
 * SPT 4.0 — só os valores, na sequência, logo depois do marcador:
 *
 *   ModMetadata, " { ", "com.autor.mod", "Mod", "Autor", "2.1.0", "~4.0.0", "MIT"
 *
 * SPT 4.1 — os RÓTULOS vêm primeiro, todos, e só então os valores:
 *
 *   ModMetadata, " { ", "ModGuid = ", ", Name = ", ..., ", License = ",
 *   "com.autor.mod", "Mod", "Autor", "2.1.0", "~4.1.0", "MIT"
 *
 * Foi essa mudança que quebrou a leitura na 0.5.3: o parser antigo olhava nove
 * strings depois do marcador, que no 4.1 são todas rótulo, e devolvia vazio.
 *
 * Por que NÃO parear rótulo com valor por índice, que seria o óbvio: campo vazio
 * não gera literal, e campo booleano NUNCA gera (HasPrepatcher e IsBundleMod
 * aparecem em todos os mods e não emitem string, porque true/false não é
 * literal de string no .NET). Medido em 29 mods reais: 11 rótulos contra 6
 * valores é comum. Então continuamos classificando os valores por FORMATO, que
 * é o que já estava testado; os rótulos servem pra duas coisas só, mas que não
 * dá pra obter de outro jeito:
 *
 *   1. saber onde o bloco de valores COMEÇA (depois do último rótulo)
 *   2. saber se Incompatibilities vem antes de ModDependencies
 *
 * O item 2 resolve a única ambiguidade real do formato. Os dois campos despejam
 * GUID no mesmo lugar, mas ModDependencies é um mapa GUID -> faixa de versão e
 * portanto emite SEMPRE o par ("com.wtt.commonlib", "~3.0"), enquanto
 * Incompatibilities é uma lista e emite o GUID sozinho. Conferido em cinco mods
 * reais: o ozen.InstantInsurance lista quatro GUIDs sem faixa nenhuma (mods de
 * seguro concorrentes — incompatibilidade), e Scorpion, Eco-WW2-Pack e
 * WTT-ContentBackport trazem com.wtt.commonlib seguido da faixa (dependência).
 * Sem essa distinção, os quatro do ozen virariam "dependência faltando".
 */
function parseServerModMetadata(utf16: string[]): DllModMetadata | null {
  let anchor = utf16.findIndex((v) => v === "ModMetadata");
  if (anchor === -1) {
    // O nome do record é do autor: o SAIN chama o dele de "SAINServermodMetadata".
    // O que não muda é o rótulo "ModGuid = " que o ToString do record gera, e ele
    // só existe no metadata de mod de servidor do SPT 4. A âncora fica logo antes
    // (e antes do " { ", quando ele vem separado).
    const rotuloGuid = utf16.findIndex((v) => /^,?\s*ModGuid\s*=\s*$/.test(v));
    if (rotuloGuid === -1) return null;
    anchor = rotuloGuid - 1;
    if (anchor >= 0 && DLL_ABERTURA_RE.test(utf16[anchor])) anchor--;
  }

  // Consome o cabeçalho: a abertura do bloco e a sequência de rótulos, se houver.
  // Sem rótulo nenhum é o layout 4.0, e a janela começa logo aqui.
  const rotulos: string[] = [];
  let i = anchor + 1;
  while (i < utf16.length) {
    if (DLL_ABERTURA_RE.test(utf16[i])) {
      i++;
      continue;
    }
    const m = DLL_ROTULO_RE.exec(utf16[i]);
    if (!m) break;
    rotulos.push(m[1]);
    i++;
  }

  // A janela acompanha quantos campos o mod declarou, com folga pros pares de
  // dependência (cada um ocupa duas posições).
  const tamanho = rotulos.length > 0 ? rotulos.length + 6 : 10;
  const bruta = utf16.slice(i, i + tamanho);

  // ...mas essa folga sozinha vaza. Verificado contra 46 mods reais: sem corte,
  // o Tyfon.HideoutInProgress.Server "declarava incompatibilidade" com o próprio
  // namespace dele (Tyfon.HideoutInProgress, que aparece bem depois do bloco,
  // atrás de mensagens de log), e dois mods ganhavam versão de QUATRO partes
  // vinda do AssemblyVersion — justamente o valor que a doc deste arquivo diz
  // pra nunca usar.
  //
  // O corte usa a única regularidade estrutural disponível: nas 7 ordens de
  // rótulo observadas, Url e License vêm SEMPRE depois de Incompatibilities e
  // ModDependencies. Então a primeira url ou licença marca o fim do que
  // interessa — nenhum dos dois é usado pela gente, e tudo que vier depois é
  // corpo do assembly, não metadata.
  // O corte vale SÓ pro layout com rótulos. No 4.0 a ordem dos campos é livre e
  // o GUID pode vir depois da licença (caso real brightlasers, documentado
  // acima), então cortar ali perderia justamente o campo mais importante.
  const fim = rotulos.length > 0 ? bruta.findIndex((v) => DLL_LICENSE_RE.test(v) || /^https?:/i.test(v)) : -1;
  const janela = fim >= 0 ? bruta.slice(0, fim) : bruta;

  const ehGuid = (v: string) => looksLikeModGuid(v);
  const ehVersao = (v: string) => DLL_VERSION_RE.test(v);
  const ehConstraint = (v: string) => DLL_CONSTRAINT_RE.test(v) && /\d/.test(v);

  // Onde está o GUID do próprio mod. Os valores seguem a ordem dos rótulos, e
  // na grande maioria ModGuid abre a lista: aí o PRIMEIRO GUID é o do mod e os
  // demais são dependência ou incompatibilidade.
  //
  // Mas há mod que declara ModGuid DEPOIS de Url/License (caso real: Hood's
  // Gambler Trader 2.0.1, relato do jsheppard). O corte acima para no link, e
  // "o primeiro GUID" virava a DEPENDÊNCIA (com.wtt.contentbackport): o app
  // passava a tratar o Gambler Trader como o Content Backport, e a checagem de
  // atualização instalava um mod no lugar do outro. Quando os rótulos dizem que
  // o GUID vem depois do link, ele é lido logo depois do corte.
  const iRotGuid = rotulos.indexOf("ModGuid");
  const guidDepoisDoLink =
    iRotGuid >= 0 &&
    ["Url", "License"].some((r) => {
      const k = rotulos.indexOf(r);
      return k >= 0 && k < iRotGuid;
    });
  let guid: string | undefined;
  let primeiroGuid = -1;
  if (guidDepoisDoLink) {
    // Depois do corte: pula o próprio link/licença e pega o primeiro GUID logo ali.
    const inicio = fim >= 0 ? fim : janela.length;
    guid = bruta.slice(inicio, inicio + 4).find(ehGuid);
  }
  if (!guid) {
    primeiroGuid = janela.findIndex(ehGuid);
    guid = primeiroGuid >= 0 ? janela[primeiroGuid] : undefined;
  }

  const version = janela.find(ehVersao);
  // A primeira constraint é o SptVersion; as seguintes pertencem a dependências.
  const sptVersion = janela.find(ehConstraint);

  const textual = janela.filter(
    (v) =>
      !ehGuid(v) &&
      !ehVersao(v) &&
      !ehConstraint(v) &&
      !DLL_LICENSE_RE.test(v) &&
      !/^https?:/i.test(v) &&
      looksLikeModName(v)
  );

  // Dependência vs incompatibilidade: o GUID seguido de faixa é dependência.
  // O sozinho é incompatibilidade — mas só quando o mod declarou o campo, senão
  // é ruído do assembly (um GUID solto sem contexto não prova nada).
  // Sem rótulo não dá pra saber se o mod sequer tem o campo Incompatibilities
  // (é campo do formato 4.1), então no layout antigo não classificamos nada como
  // incompatibilidade — melhor não reportar do que reportar errado.
  const declarouIncompat = rotulos.includes("Incompatibilities");
  const dependencies: ModDependency[] = [];
  const incompatibilities: string[] = [];
  // Com o GUID do mod fora da janela (depois do link), toda a janela é
  // dependência/incompatibilidade: começa do zero.
  // Sem GUID nenhum, não há âncora: nada é classificado (como antes).
  const inicioDeps = guidDepoisDoLink && primeiroGuid === -1 ? 0 : primeiroGuid >= 0 ? primeiroGuid + 1 : -1;
  for (let k = inicioDeps; k >= 0 && k < janela.length; k++) {
    const valor = janela[k];
    if (!ehGuid(valor)) continue;
    const seguinte = janela[k + 1];
    if (seguinte && ehConstraint(seguinte)) {
      dependencies.push({ guid: valor, constraint: seguinte });
      k++; // a faixa já foi consumida
    } else if (declarouIncompat) {
      incompatibilities.push(valor);
    }
  }

  if (!guid && !version) return null;
  return {
    guid,
    name: textual[0],
    author: textual[1],
    version,
    sptVersion,
    dependencies: dependencies.length > 0 ? dependencies : undefined,
    incompatibilities: incompatibilities.length > 0 ? incompatibilities : undefined
  };
}

/**
 * Client mod (BepInEx): [BepInPlugin(GUID, Nome, Versão)]. Argumentos de atributo
 * são constantes de compilação e ficam no heap #Blob em UTF-8 — NÃO em UTF-16 —,
 * por isso ler só UTF-16 não achava nada nesses mods. Os três valores ficam
 * adjacentes, e o GUID é minúsculo por convenção (o que o distingue dos namespaces
 * PascalCase do próprio assembly, tipo "DrakiaXYZ.BigBrain").
 * Esse formato não tem campo de autor — deixamos vazio em vez de inventar.
 */
/**
 * Dependências declaradas por [BepInDependency] num assembly de client.
 *
 * Ao contrário de todo o resto deste arquivo, aqui a leitura é por BYTE e não
 * por string extraída, porque as duas formas do atributo se distinguem por um
 * NÚMERO:
 *
 *   [BepInDependency("com.SPT.core", "4.1.0")]                -> versão mínima
 *   [BepInDependency("com.fika.core", DependencyFlags.Soft)]  -> opcional
 *
 * No blob do atributo, o primeiro grava uma segunda string depois do GUID; o
 * segundo grava um uint32 (1 = Hard, 2 = Soft). Extrair só texto não separa os
 * dois, e tratar dependência OPCIONAL como obrigatória encheria a lista de
 * aviso falso — o Fika é soft em praticamente todo mod que o menciona.
 *
 * Blob de atributo guarda string como "SerString": um byte de tamanho seguido do
 * texto UTF-8. O prólogo 01 00 marca o início do blob. Então o padrão procurado
 * é literalmente: 01 00 <tam> <guid> e, logo depois, versão ou flag.
 *
 * O que vem depois é TODO o discriminador, e foi medido em 73 DLLs reais: um
 * GUID seguido de uma string que NÃO é versão é o BepInPlugin do próprio mod
 * (guid + nome), não uma dependência. Sem essa distinção, todo mod declararia
 * dependência de si mesmo.
 */
function parseClientDependencies(buffer: Buffer): { dependencies: ModDependency[]; opcionais: string[] } {
  const dependencies: ModDependency[] = [];
  const opcionais: string[] = [];
  const vistos = new Set<string>();

  const lerSerString = (pos: number): { texto: string; fim: number } | null => {
    if (pos < 0 || pos >= buffer.length) return null;
    const n = buffer[pos];
    // Tamanho de 1 byte cobre qualquer GUID ou versão plausível; 0x80+ indica
    // codificação estendida, que aqui só apareceria em string longa demais.
    if (n === 0 || n >= 0x80 || pos + 1 + n > buffer.length) return null;
    const bruto = buffer.subarray(pos + 1, pos + 1 + n);
    for (const b of bruto) if (b < 0x20 || b > 0x7e) return null;
    return { texto: bruto.toString("latin1"), fim: pos + 1 + n };
  };

  for (let i = 0; i + 3 < buffer.length; i++) {
    if (buffer[i] !== 0x01 || buffer[i + 1] !== 0x00) continue; // prólogo do blob
    const guid = lerSerString(i + 2);
    if (!guid || !looksLikeModGuid(guid.texto)) continue;

    const seguinte = lerSerString(guid.fim);
    if (seguinte) {
      // String depois do GUID: só é dependência se for versão. Se for outra
      // coisa, é o nome do BepInPlugin do próprio mod.
      if (!DLL_VERSION_RE.test(seguinte.texto)) continue;
      if (vistos.has(guid.texto)) continue;
      vistos.add(guid.texto);
      dependencies.push({ guid: guid.texto, constraint: `>=${seguinte.texto}` });
      continue;
    }

    if (guid.fim + 4 > buffer.length) continue;
    const flag = buffer.readUInt32LE(guid.fim);
    if (flag !== 1 && flag !== 2) continue;
    if (vistos.has(guid.texto)) continue;
    vistos.add(guid.texto);
    // Sem faixa declarada: qualquer versão instalada serve.
    if (flag === 1) dependencies.push({ guid: guid.texto, constraint: "*" });
    else opcionais.push(guid.texto);
  }

  return { dependencies, opcionais };
}

function parseClientModMetadata(ascii: string[]): DllModMetadata | null {
  // Coleta TODOS os blocos (guid, nome, versão) plausíveis e fica com o de GUID mais
  // "qualificado" (mais segmentos de domínio invertido).
  //
  // Exigir 3+ segmentos, como antes, servia pra pular um bloco falso que alguns
  // assemblies carregam antes do verdadeiro — mas descartava GUID legítimo de 2
  // segmentos ("Kat.BetterAmmoLoadingList", "Tosox.DynamicItemWeights"), e esses mods
  // ficavam sem versão nenhuma na lista. Escolher o mais qualificado resolve os dois:
  // no IcyClawz, o falso tem 2 segmentos e o real tem 3, então o real ganha.
  const candidates: { meta: DllModMetadata; segments: number }[] = [];
  for (let i = 0; i < ascii.length - 2; i++) {
    const value = ascii[i];
    if (!looksLikeModGuid(value)) continue;
    const name = ascii[i + 1];
    const version = ascii[i + 2];
    if (!looksLikeModName(name) || !DLL_VERSION_RE.test(version)) continue;
    candidates.push({ meta: { guid: value, name, version }, segments: value.split(".").length });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.segments - a.segments);
  return candidates[0].meta;
}

/**
 * De que lado do jogo o assembly veio. Importa porque BepInPlugin é atributo do
 * BepInEx e portanto SÓ existe em mod de client — rodar o parser de client num
 * DLL de server não é fallback, é chute. Verificado num caso real: o
 * Tyfon.UIFixes.Server não tem bloco ModMetadata, e o parser de client montava
 * um BepInPlugin inexistente a partir de strings adjacentes do #Blob, com o
 * namespace como "GUID" e o AssemblyVersion (6.0.1.0) como versão do mod.
 * "auto" existe pros pontos em que a origem é desconhecida (órfão, manifesto).
 */
export type LadoDoMod = "server" | "client" | "auto";

export function parseModMetadataFromStrings(
  utf16: string[],
  ascii: string[] = [],
  lado: LadoDoMod = "auto"
): DllModMetadata {
  const doServidor = parseServerModMetadata(utf16);
  if (doServidor) return doServidor;
  if (lado === "server") return {};
  return parseClientModMetadata(ascii) ?? {};
}

/** Uma faixa de versão, e não o GUID da próxima dependência. */
const PARECE_FAIXA_RE = /^\s*[v~^<>=*\d]/i;

/**
 * Metadata lida pelo formato .NET (dotnet.ts). null quando o DLL não declara
 * nenhuma: é um ajudante, ou está do lado errado.
 */
function metadataDoAssembly(a: AssemblyLido, lado: LadoDoMod): DllModMetadata | null {
  const s = a.servidor;
  if (s) {
    const dependencies: ModDependency[] = [];
    const pares = s.ModDependencies ?? []; // guid, faixa, guid, faixa...
    for (let i = 0; i < pares.length; i++) {
      const temFaixa = PARECE_FAIXA_RE.test(pares[i + 1] ?? "");
      dependencies.push({ guid: pares[i], constraint: temFaixa ? pares[i + 1] : "*" });
      if (temFaixa) i++;
    }
    return {
      guid: s.ModGuid?.[0],
      name: s.Name?.[0],
      author: s.Author?.[0],
      version: s.Version?.[0],
      sptVersion: s.SptVersion?.[0],
      dependencies: dependencies.length > 0 ? dependencies : undefined,
      incompatibilities: s.Incompatibilities
    };
  }
  if (lado === "server" || a.plugins.length === 0) return null;
  const { guid, name, version } = a.plugins[0];
  const obrigatorias = a.dependencias.filter((d) => !d.opcional).map(({ guid, constraint }) => ({ guid, constraint }));
  const opcionais = a.dependencias.filter((d) => d.opcional).map((d) => d.guid);
  return {
    guid,
    name,
    version,
    dependencies: obrigatorias.length > 0 ? obrigatorias : undefined,
    optionalDependencies: opcionais.length > 0 ? opcionais : undefined,
    ...alvoDoPlugin(a.referencias)
  };
}

/** O que só existe em cada geração do client: o assembly do BepInEx e os do próprio SPT. */
const GERACOES: { loader: ClientLoader; bepinex: string; spt: RegExp }[] = [
  { loader: "il2cpp", bepinex: "BepInEx.Core", spt: /^sptushonka\./i },
  { loader: "mono", bepinex: "BepInEx", spt: /^spt-(common|core|custom|debugging|reflection|singleplayer)$/i }
];

/**
 * Pra que SPT um DLL de client foi compilado. Não existe campo pra isso no
 * BepInPlugin, mas a referência aos DLLs do SPT guarda a versão deles, que desde
 * o 4.1 é a do SPT. Antes disso era quase sempre 1.0.0.0, que só diz "anterior
 * ao 4.1". São as referências que o próprio SPT confere ao abrir o jogo.
 */
export function alvoDoPlugin(referencias: Referencia[]): Pick<DllModMetadata, "sptVersion" | "clientLoader"> {
  const geracao = GERACOES.find((g) => referencias.some((r) => r.nome === g.bepinex || g.spt.test(r.nome)));
  if (!geracao) return {};
  const versoes = referencias
    .filter((r) => geracao.spt.test(r.nome))
    .map((r) => lerVersao(r.versao)!)
    .sort((a, b) => b[0] - a[0] || b[1] - a[1]); // o SPT usa a maior
  const [maior, menor] = versoes[0] ?? [];
  return {
    clientLoader: geracao.loader,
    sptVersion: maior === undefined ? undefined : maior < 2 ? "<4.1" : `${maior}.${menor}`
  };
}

export function readDllModMetadata(dllPath: string, lado: LadoDoMod = "auto"): DllModMetadata {
  try {
    const buffer = fs.readFileSync(dllPath);
    if (buffer.length < 2 || buffer[0] !== 0x4d || buffer[1] !== 0x5a) return {}; // não é PE ("MZ")

    // Primeiro o leitor exato. Se o assembly é legível e não declara nada, o de
    // client por texto só acharia os atributos genéricos de qualquer DLL (foi
    // assim que o SAIN.Preset.Shared virou "mod"): sobra tentar o bloco com
    // rótulos do servidor, que não se confunde com outra coisa.
    const lido = lerAssembly(buffer);
    if (lido) return metadataDoAssembly(lido, lado) ?? parseServerModMetadata(extractUtf16Strings(buffer)) ?? {};

    // Ilegível como .NET (ofuscado, cortado): o leitor por texto de antes.
    const meta = parseModMetadataFromStrings(extractUtf16Strings(buffer), extractAsciiStrings(buffer), lado);

    // BepInDependency é atributo do BepInEx, então só faz sentido no client — e
    // precisa do buffer, não das strings extraídas (ver parseClientDependencies).
    // Só complementa: se o bloco ModMetadata do server já trouxe dependência,
    // aquela é a declaração canônica e fica.
    if (lado !== "server" && !meta.dependencies) {
      const { dependencies, opcionais } = parseClientDependencies(buffer);
      if (dependencies.length > 0) meta.dependencies = dependencies;
      if (opcionais.length > 0) meta.optionalDependencies = opcionais;
    }
    return meta;
  } catch {
    return {};
  }
}

const MODGUID_UTF16 = Buffer.from("ModGuid", "utf16le");

interface MetadataDoMod {
  version?: string;
  author?: string;
  guid?: string;
  declaredName?: string;
  sptVersion?: string;
  /** GUIDs exigidos, lidos do DLL. Sobe até o ModInfo pra que a interface saiba
   *  QUEM depende de uma lib sem ter que reler os DLLs a cada pergunta. */
  requiresGuids?: string[];
  clientLoader?: ClientLoader;
}

function resumoDoDll(meta: DllModMetadata): MetadataDoMod {
  return {
    version: meta.version,
    author: meta.author,
    guid: meta.guid,
    declaredName: meta.name,
    sptVersion: meta.sptVersion,
    // Só as obrigatórias: dependência opcional não justifica dizer que o
    // mod "usa" a lib, e viraria ruído na explicação.
    requiresGuids: meta.dependencies?.map((d) => d.guid),
    clientLoader: meta.clientLoader
  };
}

/**
 * Biblioteca que um mod de client traz do lado (o Tyfon.UIFixes.Net.dll do UI
 * Fixes) não declara mod nenhum: sobra a versão do próprio arquivo. 1.0.0 é o que
 * o C# põe sozinho quando o autor não escreve nada, e viraria atualização falsa.
 */
function metadataDeBiblioteca(dll: string, lado: LadoDoMod): MetadataDoMod {
  const versao = lado === "server" ? undefined : lerAssembly(fs.readFileSync(dll))?.versao;
  return versao && versao !== "1.0.0" && versao !== "0.0.0" ? { version: versao } : {};
}

function readModMetadata(modPath: string, lado: LadoDoMod = "auto"): MetadataDoMod {
  try {
    if (!fs.existsSync(modPath)) return {};

    // Client mod pode ser uma .dll solta, sem pasta própria.
    if (!fs.statSync(modPath).isDirectory()) {
      if (!modPath.toLowerCase().endsWith(".dll")) return {};
      const meta = readDllModMetadata(modPath, lado);
      return meta.guid || meta.version ? resumoDoDll(meta) : metadataDeBiblioteca(modPath, lado);
    }

    // SPT 3.x: package.json continua valendo quando existe.
    const pkgPath = path.join(modPath, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
      if (typeof pkg.version === "string") {
        return { version: pkg.version, author, declaredName: typeof pkg.name === "string" ? pkg.name : undefined };
      }
    }

    // SPT 4 em diante: metadados dentro da DLL. Primeiro os DLLs que declaram
    // metadata de verdade (BepInPlugin no client, ModGuid no servidor): numa
    // pasta com ajudantes, o primeiro DLL em ordem alfabética podia ser um deles,
    // e os atributos genéricos dele viravam GUID e versão do mod (o client do
    // SAIN aparecia como "SAIN.Preset.Shared 4.5.1.0" em vez de me.sol.sain 4.5.1).
    // Entre esses, o que tem o nome da pasta: "7Bpencil.WeaponCamoAndStickers"
    // traz três plugins, e o primeiro no alfabeto é um secundário.
    const nomeDaPasta = path.basename(modPath).toLowerCase();
    const prioridade = (dll: string): number => {
      if (path.basename(dll).slice(0, -4).toLowerCase() === nomeDaPasta) return 0;
      try {
        const b = fs.readFileSync(dll);
        return b.includes("BepInPlugin") || b.includes("get_ModGuid") || b.includes(MODGUID_UTF16) ? 1 : 2;
      } catch {
        return 2;
      }
    };
    const ordenados = findFilesRecursive(modPath, ".dll")
      .map((dll) => ({ dll, ordem: prioridade(dll) }))
      .sort((a, b) => a.ordem - b.ordem);
    let principal: DllModMetadata | undefined;
    for (const { dll, ordem } of ordenados) {
      if (principal && (!principal.clientLoader || ordem === 2)) break;
      const meta = readDllModMetadata(dll, lado);
      if (!meta.version && !meta.guid) continue;
      if (!principal) principal = meta;
      // Pacote com um plugin pra cada geração do SPT: cada jogo carrega o seu,
      // então a geração do principal não diz nada sobre o mod.
      else if (meta.clientLoader !== principal.clientLoader) {
        return resumoDoDll({ ...principal, clientLoader: undefined, sptVersion: undefined });
      }
    }
    if (principal) return resumoDoDll(principal);
    const [primeiro] = ordenados;
    return primeiro && (primeiro.ordem === 0 || ordenados.length === 1) ? metadataDeBiblioteca(primeiro.dll, lado) : {};
  } catch {
    return {};
  }
}

/**
 * Resolve o caminho absoluto (pasta ou arquivo) de um mod já escaneado, considerando
 * se está ativo ou desabilitado. Usado pra "Abrir pasta" e outras ações pontuais.
 */
export function resolveModPath(
  clientRoot: string,
  serverRoot: string,
  mod: Pick<ModInfo, "id" | "type" | "enabled">
): string {
  const isServer = mod.type === "server";
  const base = isServer ? serverRoot : clientRoot;
  const dir = p(
    base,
    mod.enabled ? (isServer ? SERVER_MODS_DIR : CLIENT_PLUGINS_DIR) : isServer ? SERVER_MODS_DISABLED_DIR : CLIENT_PLUGINS_DISABLED_DIR
  );
  return path.join(dir, mod.id);
}
// SPT 4 também sai com build nativo de Linux (SPT.Server.Linux / SPT.Launcher.Linux).
// No Linux o nativo vem primeiro: o .exe ali só roda pelo Wine.
const SERVER_EXE_WINDOWS = ["SPT.Server.exe", "Aki.Server.exe"];
const SERVER_EXE_LINUX = ["SPT.Server.Linux"];
const SERVER_EXE_CANDIDATES = [...SERVER_EXE_WINDOWS, ...SERVER_EXE_LINUX];
/** Fonte da versão do SPT quando não há .exe (servidor nativo de Linux): os assemblies .NET têm o mesmo bloco de versão. */
const SERVER_VERSION_DLLS = ["SPT.Server.Linux.dll", "SPT.Server.dll", "SPTarkov.Server.dll", "SPTarkov.Server.Core.dll"];
const CLIENT_EXE_CANDIDATES = ["EscapeFromTarkov.exe"];

function hasClientMarkers(dir: string): boolean {
  return CLIENT_EXE_CANDIDATES.some((exe) => fs.existsSync(path.join(dir, exe))) || fs.existsSync(path.join(dir, "BepInEx"));
}

/** Prova FORTE de raiz do servidor: o executável dele. */
const LAUNCHER_EXE_WINDOWS = ["SPT.Launcher.exe", "Aki.Launcher.exe"];
const LAUNCHER_EXE_LINUX = ["SPT.Launcher.Linux"];

function candidatosPorPlataforma(alvo: "server" | "launcher", plataforma: NodeJS.Platform): string[] {
  const [win, linux] = alvo === "server" ? [SERVER_EXE_WINDOWS, SERVER_EXE_LINUX] : [LAUNCHER_EXE_WINDOWS, LAUNCHER_EXE_LINUX];
  return plataforma === "win32" ? win : [...linux, ...win];
}

/**
 * Onde está o executável do servidor ou do launcher desta instância.
 *
 * O servidor mora na raiz do servidor (SPT_Runtime no 4.1). O launcher varia
 * conforme a versão e o jeito de instalar: raiz do jogo, raiz do servidor ou uma
 * subpasta direta da raiz do jogo. Procura nessa ordem e devolve o primeiro.
 */
export function findSptExecutable(
  clientRoot: string,
  serverRoot: string,
  alvo: "server" | "launcher",
  plataforma: NodeJS.Platform = process.platform
): string | null {
  // No Windows o build de Linux nunca serve: nem procura.
  const nomes = candidatosPorPlataforma(alvo, plataforma);
  const pastas = alvo === "server" ? [serverRoot, clientRoot] : [clientRoot, serverRoot];
  try {
    for (const entrada of fs.readdirSync(clientRoot, { withFileTypes: true })) {
      if (entrada.isDirectory()) pastas.push(path.join(clientRoot, entrada.name));
    }
  } catch {
    // sem listar a raiz, fica com as duas pastas principais
  }
  for (const pasta of [...new Set(pastas)]) {
    for (const nome of nomes) {
      const alvoExe = path.join(pasta, nome);
      try {
        if (fs.statSync(alvoExe).isFile()) return alvoExe;
      } catch {
        // não está aqui
      }
    }
  }
  return null;
}

export function hasServerExe(dir: string): boolean {
  return SERVER_EXE_CANDIDATES.some((exe) => fs.existsSync(path.join(dir, exe)));
}

/**
 * Prova FRACA de raiz do servidor: só uma pasta "user". Serve de plano B, nunca de
 * primeira escolha.
 *
 * O SPT 4.1 renomeou a pasta do servidor de "SPT" pra "SPT_Runtime", e é lá que ficam o
 * SPT.Server.exe e o user/. Tratar "user" como prova forte fazia a raiz do jogo ganhar de
 * SPT_Runtime — e pior, virava profecia auto-realizável: bastava uma instalação errada
 * criar <raiz>/user/mods pra que toda detecção seguinte confirmasse a raiz errada.
 */
function hasUserFolder(dir: string): boolean {
  return fs.existsSync(path.join(dir, "user"));
}

export interface SptInstancePaths {
  clientRoot: string; // onde fica BepInEx/ e o executável do jogo
  serverRoot: string; // onde fica SPT.Server.exe e user/ — igual a clientRoot na grande maioria dos casos
  split: boolean; // true quando client e server estão em pastas diferentes
}

/**
 * Descobre onde ficam os arquivos de client (BepInEx/, exe do jogo) e de server
 * (SPT.Server.exe, user/) a partir da pasta escolhida pelo usuário. Na maioria das
 * instalações os dois estão juntos na mesma pasta. Mas o instalador oficial da SPT 4.x
 * pode criar uma estrutura "dividida": o client fica na pasta escolhida, e o server fica
 * numa subpasta (geralmente também chamada "SPT") um nível abaixo. Se isso não for
 * tratado à parte, mods de servidor (user/mods/...) acabam instalados no lugar errado —
 * o server real nem enxerga eles, porque roda de dentro da subpasta.
 */
export function resolveSptInstance(chosenPath: string): { instance: SptInstancePaths; autoDetected: boolean } | null {
  if (!fs.existsSync(chosenPath) || !fs.statSync(chosenPath).isDirectory()) return null;

  const chosenHasClient = hasClientMarkers(chosenPath);
  const subEntries = fs.readdirSync(chosenPath, { withFileTypes: true }).filter((e) => e.isDirectory());
  const subPaths = subEntries.map((e) => path.join(chosenPath, e.name));

  // O executável do servidor decide, onde quer que ele esteja — raiz ou subpasta
  // (SPT_Runtime no 4.1, SPT no 4.0). Só se não houver executável em lugar nenhum é que
  // a pasta "user" entra como pista.
  //
  // A SUBPASTA vem primeiro quando a pasta escolhida é a raiz do JOGO. Caso real: um
  // usuário tinha cópias soltas de SPT.Server.exe e SPT.Launcher.exe na raiz, além das
  // verdadeiras em SPT_Runtime — e como a raiz era testada antes, ela ganhava e os mods
  // de servidor iam parar em <raiz>/user/mods. Se a pasta escolhida tem marcadores de
  // CLIENT, ela é a raiz do jogo, e num layout dividido o servidor mora numa subpasta:
  // um executável ali fora é sobra, não a instalação de verdade.
  let serverRoot: string | undefined;
  const subComExe = subPaths.find(hasServerExe);
  if (chosenHasClient && subComExe) serverRoot = subComExe;
  else if (hasServerExe(chosenPath)) serverRoot = chosenPath;
  else serverRoot = subComExe;
  if (!serverRoot) {
    if (hasUserFolder(chosenPath)) serverRoot = chosenPath;
    else serverRoot = subPaths.find(hasUserFolder);
  }

  let clientRoot = chosenHasClient ? chosenPath : undefined;
  if (!clientRoot) clientRoot = subPaths.find(hasClientMarkers);

  // Se achamos o server mas nenhum client aqui embaixo, olha pra CIMA antes de desistir.
  // No layout do SPT 4.1 o server mora em <jogo>/SPT_Runtime, e a mensagem de erro daqui
  // manda o usuário escolher "a pasta que tem o SPT.Server.exe" — ou seja, o próprio app
  // induz a selecionar SPT_Runtime. Sem esse passo, o fallback de baixo usaria SPT_Runtime
  // como raiz de client e os mods de client iriam pra SPT_Runtime/BepInEx/plugins, onde o
  // jogo nunca vai enxergar.
  if (serverRoot && !clientRoot) {
    const parent = path.dirname(chosenPath);
    if (parent !== chosenPath && hasClientMarkers(parent)) clientRoot = parent;
  }

  if (clientRoot && serverRoot) {
    const split = clientRoot !== serverRoot;
    const autoDetected = clientRoot !== chosenPath || serverRoot !== chosenPath;
    return { instance: { clientRoot, serverRoot, split }, autoDetected };
  }

  // Achou só um dos dois (ex: só o client, se o server nunca rodou ainda) — usa o mesmo
  // caminho pros dois, mantendo o comportamento de antes pra esse caso.
  const single = clientRoot || serverRoot;
  if (single) {
    return { instance: { clientRoot: single, serverRoot: single, split: false }, autoDetected: single !== chosenPath };
  }

  return null;
}

// --- Arquivos de dados do app dentro da instância ---
//
// Até a 0.7.0 ficavam soltos na raiz do SPT (.spt-mod-manager-*.json), junto dos
// executáveis — e quem organiza atalhos do servidor e do launcher nessa pasta
// pediu pra tirar dali. Agora moram em <raiz do servidor>/user/spt-mod-manager/:
// continuam dentro da instância (vão junto se ela for copiada pra outro PC) e o
// SPT ignora pastas desconhecidas em user/.
//
// "Raiz do servidor" e não a pasta passada: no layout dividido do 4.1 a pasta
// passada é a do jogo (client), e criar um user/ ali seria lixo novo na raiz —
// justamente o que se queria evitar. Sem servidor detectável (testes, instância
// incompleta), cai na própria pasta passada.
export const META_DIR_PARTS = ["user", "spt-mod-manager"];
export type MetaFile = "registry" | "aliases" | "manifest" | "forge-match" | "categories";

const metaDirPorRaiz = new Map<string, string>();

export function getMetaDir(root: string): string {
  const guardado = metaDirPorRaiz.get(root);
  if (guardado) return guardado;
  let base = root;
  try {
    const servidor = resolveSptInstance(root)?.instance.serverRoot;
    if (servidor && fs.existsSync(servidor)) base = servidor;
  } catch {
    // detecção é melhoria; sem ela, a pasta passada serve
  }
  const dir = path.join(base, ...META_DIR_PARTS);
  metaDirPorRaiz.set(root, dir);
  return dir;
}

/** Onde o arquivo morava até a 0.7.0. */
export function legacyMetaPath(root: string, nome: MetaFile): string {
  return path.join(root, `.spt-mod-manager-${nome}.json`);
}

/**
 * Caminho do arquivo de dados, migrando o da 0.7.0 na primeira vez que é pedido.
 *
 * A migração MOVE (não copia): deixar a cópia antiga na raiz não resolveria o
 * pedido, e duas cópias divergiriam. Se o novo já existe, o antigo fica onde
 * está — é sobra de alguém que voltou pra 0.7.0, e o novo é o que vale.
 */
export function metaPath(root: string, nome: MetaFile): string {
  const dir = getMetaDir(root);
  const novo = path.join(dir, `${nome}.json`);
  const antigo = legacyMetaPath(root, nome);
  try {
    if (!fs.existsSync(novo) && fs.existsSync(antigo)) {
      fs.mkdirSync(dir, { recursive: true });
      try {
        fs.renameSync(antigo, novo);
      } catch {
        // rename recusado (antivírus segurando o arquivo, outro disco): copia e
        // tenta apagar; se não apagar, o novo já vale e o antigo vira sobra inofensiva
        fs.copyFileSync(antigo, novo);
        try {
          fs.rmSync(antigo, { force: true });
        } catch {
          // fica pra próxima
        }
      }
    }
  } catch {
    // sem migrar, lê o antigo pra não sumir com os dados de ninguém
    if (!fs.existsSync(novo) && fs.existsSync(antigo)) return antigo;
  }
  return novo;
}

/** Grava um arquivo de dados criando a pasta se preciso. */
function gravarMeta(root: string, nome: MetaFile, dados: unknown) {
  const alvo = metaPath(root, nome);
  fs.mkdirSync(path.dirname(alvo), { recursive: true });
  gravarJsonAtomico(alvo, dados);
}

// --- Registro local de mods instalados via app (pra saber a diferença de "instalado manualmente") ---
function getRegistryPath(sptPath: string): string {
  return metaPath(sptPath, "registry");
}

function loadRegistry(sptPath: string): RegistryEntry[] {
  const regPath = getRegistryPath(sptPath);
  if (!fs.existsSync(regPath)) return [];
  try {
    return JSON.parse(fs.readFileSync(regPath, "utf-8"));
  } catch {
    return [];
  }
}

/**
 * Grava inteiro ou não grava: escreve num temporário e troca de nome. A
 * instalação roda num processo separado (pra janela não travar), e o processo
 * principal pode ler o registro no meio: sem isto ele podia pegar o arquivo
 * pela metade e achar que nenhum mod foi instalado pelo app.
 */
export function gravarJsonAtomico(target: string, dados: unknown) {
  const texto = JSON.stringify(dados, null, 2);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, texto, "utf-8");
    fs.renameSync(tmp, target);
  } catch {
    // Troca recusada (antivírus ou outro programa segurando o target no
    // Windows): grava direto, como era antes, em vez de perder a gravação.
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // sem sobra pra limpar
    }
    fs.writeFileSync(target, texto, "utf-8");
  }
}

function saveRegistry(sptPath: string, entries: RegistryEntry[]) {
  gravarMeta(sptPath, "registry", entries);
}

function addToRegistry(sptPath: string, entry: RegistryEntry) {
  // Instalado pelo catálogo com versão conhecida: a versão informada à mão
  // ("Informar versão" / "Vincular à página do mod") deixa de valer. Ela ganha
  // de tudo no scan, então sem isto o mod atualizado continuava aparecendo na
  // versão velha e a checagem oferecia a mesma atualização pra sempre (relato
  // do raydenx). O vínculo com a página continua.
  if (entry.source === "archive-install" && entry.forgeVersion) {
    esquecerVersaoManual(sptPath, nomeOriginalDaPasta(entry.id, entry.type));
  }
  const reg = loadRegistry(sptPath);
  // A identidade de uma entrada é id + tipo, não só o id: um pacote pode instalar uma
  // parte servidor e uma cliente com o MESMO nome de pasta (o Wedge faz isso). Filtrar
  // só por id fazia o registro da segunda apagar o da primeira.
  const filtered = reg.filter((e) => !(e.id === entry.id && e.type === entry.type));
  filtered.push(entry);
  saveRegistry(sptPath, filtered);
}

function removeFromRegistry(sptPath: string, id: string, type?: ModType) {
  const reg = loadRegistry(sptPath);
  // Mesma razão do addToRegistry: sem o tipo, remover a parte servidor do Wedge apagaria
  // também o registro da parte cliente, que tem o mesmo id.
  saveRegistry(
    sptPath,
    reg.filter((e) => !(e.id === id && (type === undefined || e.type === type)))
  );
}

// --- Aliases (nome de exibição customizado, não mexe em arquivo nenhum) ---
function getAliasesPath(sptPath: string): string {
  return metaPath(sptPath, "aliases");
}

export function loadAliases(sptPath: string): Record<string, string> {
  const aliasPath = getAliasesPath(sptPath);
  if (!fs.existsSync(aliasPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(aliasPath, "utf-8"));
  } catch {
    return {};
  }
}

export function saveAliases(sptPath: string, aliases: Record<string, string>) {
  gravarMeta(sptPath, "aliases", aliases);
}

export function setModAlias(sptPath: string, modId: string, alias: string): { success: boolean; message: string } {
  const aliases = loadAliases(sptPath);
  const trimmed = alias.trim();
  if (trimmed.length === 0) {
    delete aliases[modId];
    saveAliases(sptPath, aliases);
    return { success: true, message: "Name restored to original." };
  }
  aliases[modId] = trimmed;
  saveAliases(sptPath, aliases);
  return { success: true, message: "Name updated." };
}

// --- Manifesto de arquivos "órfãos" (mods hybrid instalados via merge sem pasta nomeada) ---
// Quando um zip/7z/rar traz user/ e/ou BepInEx/ mas os arquivos não caem em nenhuma pasta
// reconhecível (user/mods/<nome> ou BepInEx/plugins/<nome>), a gente rastreia individualmente
// cada arquivo que entrou, pra esse "mod" pelo menos aparecer como uma linha removível na lista
// em vez de virar um registro fantasma que ninguém consegue gerenciar.
function getManifestPath(sptPath: string): string {
  return metaPath(sptPath, "manifest");
}

function loadManifest(sptPath: string): Record<string, string[]> {
  const manifestPath = getManifestPath(sptPath);
  if (!fs.existsSync(manifestPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch {
    return {};
  }
}

function saveManifest(sptPath: string, manifest: Record<string, string[]>) {
  gravarMeta(sptPath, "manifest", manifest);
}

function addManifestEntry(sptPath: string, id: string, relativeFiles: string[]) {
  const manifest = loadManifest(sptPath);
  manifest[id] = relativeFiles;
  saveManifest(sptPath, manifest);
}

function removeManifestEntry(sptPath: string, id: string) {
  const manifest = loadManifest(sptPath);
  delete manifest[id];
  saveManifest(sptPath, manifest);
}

/** Lista todo arquivo (recursivo) dentro de baseDir, com caminho relativo usando "/" sempre. */
export function listFilesRelative(baseDir: string, currentDir: string = baseDir): string[] {
  let results: string[] = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(listFilesRelative(baseDir, full));
    } else {
      results.push(path.relative(baseDir, full).split(path.sep).join("/"));
    }
  }
  return results;
}

// --- Load order (server mods carregam em ordem alfabética; prefixamos com número) ---
function stripLoadOrderPrefix(name: string): { order: number; cleanName: string } {
  const match = name.match(/^(\d{2})_(.+)$/);
  if (match) {
    return { order: parseInt(match[1], 10), cleanName: match[2] };
  }
  return { order: 99, cleanName: name };
}

// --- Escanear mods instalados ---
/**
 * Monta os dados de export da lista de mods atual — reaproveita o scanMods, então
 * reflete exatamente o que a UI mostra (nome original, tipo, status, versão/autor quando há).
 */
export function exportModListData(clientRoot: string, serverRoot: string) {
  const mods = scanMods(clientRoot, serverRoot);
  return {
    exportedAt: new Date().toISOString(),
    mods: mods.map((m) => ({
      name: m.originalName,
      type: m.type,
      enabled: m.enabled,
      version: m.version,
      author: m.author,
      // O GUID é o que permite restaurar a lista por identificador exato depois, em vez
      // de tentar adivinhar pelo nome da pasta (que quase nunca é igual ao nome na Forge).
      guid: m.guid
    }))
  };
}

/**
 * Compara uma lista de nomes de mods importada (de um export anterior, seu ou de outra
 * pessoa) contra o que está instalado agora. Não instala nada automaticamente — a gente
 * não guarda os arquivos originais dos mods, então o mais honesto é mostrar a diferença
 * pra você decidir o que reinstalar manualmente.
 */
export function compareModList(clientRoot: string, serverRoot: string, importedNames: string[]): ModListComparison {
  const currentNames = scanMods(clientRoot, serverRoot).map((m) => m.originalName);
  const currentSet = new Set(currentNames);
  const importedSet = new Set(importedNames);
  return {
    missing: importedNames.filter((n) => !currentSet.has(n)),
    extra: currentNames.filter((n) => !importedSet.has(n))
  };
}

export interface ConflictReport {
  clientFileConflicts: { fileName: string; mods: string[] }[];
  duplicateServerNames: { declaredName: string; mods: string[] }[];
  duplicateClientMods?: { declaredName: string; mods: string[] }[];
}

/**
 * Checagem de conflitos best-effort, no nível de arquivo — não é (e não tenta ser) uma análise
 * semântica de "esses dois mods mexem no mesmo item do jogo". O que dá pra detectar com segurança
 * a partir do sistema de arquivos:
 *
 * 1) DLLs com o mesmo nome vindas de mods client DIFERENTES — o BepInEx carrega toda DLL que
 *    achar recursivamente em BepInEx/plugins/, então duas cópias de uma mesma dependência (ou
 *    duas dlls homônimas de mods diferentes) podem colidir em tempo de execução.
 * 2) Mods server com o mesmo "name" declarado no package.json, mas em pastas diferentes — sinal
 *    clássico de "instalei o mesmo mod duas vezes sem perceber" (ex: atualizaram e a pasta antiga
 *    não foi removida).
 */
/**
 * Compara a restrição de versão do SPT declarada pelo mod com a versão da instância.
 *
 * Isso é 100% LOCAL: a informação vem da DLL do próprio mod ("~4.0.0", "4.0.13", "~4.0"),
 * então funciona sem consultar API nenhuma — o que importa muito agora que a Forge vai
 * sair do ar. É a parte mais útil do que a checagem online entregava.
 *
 * Retorna "unknown" quando o mod não declara nada (mods 3.x, ou 4.0 que omitem o campo):
 * nesse caso não dá pra afirmar nada, e afirmar seria pior que ficar calado.
 */
export function checkSptCompatibility(
  modConstraint: string | undefined,
  instanceVersion: string | undefined
): "compatible" | "incompatible" | "unknown" {
  // Mesma regra do servidor do SPT (node-semver): ver semver.ts. A versão
  // anterior lia só o primeiro pedaço da faixa e aprovava ">=4.0.0 <4.1.0"
  // no 4.1.6.
  const r = satisfaz(modConstraint, instanceVersion);
  return r === null ? "unknown" : r ? "compatible" : "incompatible";
}

/**
 * O que acontece com um mod de client feito pra outro SPT. São duas coisas
 * diferentes, e nenhuma aparece no app nem no servidor:
 *
 *   "ignored": é de outra geração (Mono no 4, IL2CPP no 5). O BepInEx só carrega
 *     plugin que referencia o assembly dele, então pula este sem mostrar nada.
 *   "game-exits": é da mesma geração, mas de outra versão (4.0 no 4.1, 5.0 no
 *     5.1). Desde o 4.1.3 o SPT confere isso ao abrir o jogo e, com um mod assim
 *     na pasta, mostra "Outdated Mods" e fecha (PluginValidator no 4.x,
 *     StartupChecks no 5.x).
 *
 * Antes do 4.1.3 ninguém confere, e mod de versão vizinha costuma funcionar:
 * o app também não diz nada.
 */
export function efeitoNoClient(
  mod: Pick<ModInfo, "sptVersion" | "clientLoader">,
  instanceVersion: string | undefined
): ClientSptEffect | undefined {
  const v = lerVersao(instanceVersion);
  if (!v) return undefined;
  if (mod.clientLoader && mod.clientLoader !== (v[0] >= 5 ? "il2cpp" : "mono")) return "ignored";
  if (!satisfaz(">=4.1.3", instanceVersion)) return undefined;
  return satisfaz(mod.sptVersion, instanceVersion) === false ? "game-exits" : undefined;
}

/**
 * A versão do SPT escolhida à mão ainda vale? Ela foi escolhida pro SPT que
 * estava na pasta. Atualizado por cima (4.1 pro 5.0), a escolha velha seguiria
 * filtrando o catálogo e baixando o arquivo da versão errada.
 *
 * `instaladaNaEscolha` é null em config de antes da 0.9.0, que não guardava isso:
 * aí só outra versão maior prova que o SPT mudou.
 */
export function escolhaAindaVale(escolhida: string, instaladaNaEscolha: string | null, instalada: string | undefined): boolean {
  if (!instalada) return true; // não deu pra ler: não descarta a escolha no escuro
  if (instaladaNaEscolha) return instaladaNaEscolha === instalada;
  const a = lerVersao(escolhida);
  const b = lerVersao(instalada);
  return !a || !b || a[0] === b[0];
}

/** Selo de compatibilidade com o SPT, pela regra do lado em que o mod roda. */
export function compatibilidadeComSpt(
  mod: ModInfo,
  instanceVersion: string | undefined
): Pick<ModInfo, "sptCompatibility" | "clientSptEffect"> {
  const sptCompatibility = checkSptCompatibility(mod.sptVersion, instanceVersion);
  if (mod.type !== "client") return { sptCompatibility };
  const clientSptEffect = efeitoNoClient(mod, instanceVersion);
  if (clientSptEffect) return { sptCompatibility: "incompatible", clientSptEffect };
  return { sptCompatibility: sptCompatibility === "incompatible" ? "unknown" : sptCompatibility };
}

export function detectConflicts(clientRoot: string, serverRoot: string): ConflictReport {
  const clientFileConflicts: { fileName: string; mods: string[] }[] = [];
  const dllOwners = new Map<string, Set<string>>();

  const clientDir = p(clientRoot, CLIENT_PLUGINS_DIR);
  if (fs.existsSync(clientDir)) {
    for (const entry of fs.readdirSync(clientDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const dlls = findFilesRecursive(path.join(clientDir, entry.name), ".dll");
        for (const dllPath of dlls) {
          const base = path.basename(dllPath);
          if (!dllOwners.has(base)) dllOwners.set(base, new Set());
          dllOwners.get(base)!.add(entry.name);
        }
      } else if (entry.name.toLowerCase().endsWith(".dll")) {
        if (!dllOwners.has(entry.name)) dllOwners.set(entry.name, new Set());
        dllOwners.get(entry.name)!.add("(solto em BepInEx/plugins)");
      }
    }
  }
  for (const [fileName, owners] of dllOwners) {
    if (owners.size > 1) clientFileConflicts.push({ fileName, mods: [...owners] });
  }

  const duplicateServerNames: { declaredName: string; mods: string[] }[] = [];
  const nameOwners = new Map<string, Set<string>>();
  const serverDir = p(serverRoot, SERVER_MODS_DIR);
  if (fs.existsSync(serverDir)) {
    for (const entry of fs.readdirSync(serverDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      // Identifica o mod pelo GUID declarado (lido da DLL no SPT 4.0) e, na falta dele,
      // pelo "name" do package.json (mods 3.x).
      //
      // Antes isso olhava só o package.json — que mods 4.0 não trazem mais, já que os
      // metadados migraram pra dentro do assembly. Ou seja, a checagem não detectava
      // duplicata nenhuma numa instalação 4.0.
      const metadata = readModMetadata(path.join(serverDir, entry.name), "server");
      const identity = metadata.guid ?? metadata.declaredName;
      if (!identity) continue;
      if (!nameOwners.has(identity)) nameOwners.set(identity, new Set());
      nameOwners.get(identity)!.add(entry.name);
    }
  }
  for (const [declaredName, owners] of nameOwners) {
    if (owners.size > 1) duplicateServerNames.push({ declaredName, mods: [...owners] });
  }

  // Duplicata de CLIENT mod: o mesmo mod instalado em duas pastas diferentes.
  // Detectado pelo GUID do BepInPlugin — nome de pasta não serve, já que a graça é
  // justamente serem nomes diferentes ("SAIN" e "SAIN.4.4.3", por exemplo).
  const duplicateClientMods: { declaredName: string; mods: string[] }[] = [];
  const clientGuidOwners = new Map<string, Set<string>>();
  if (fs.existsSync(clientDir)) {
    for (const entry of fs.readdirSync(clientDir, { withFileTypes: true })) {
      if (isProtectedClientEntry(entry.name)) continue;
      const meta = readModMetadata(path.join(clientDir, entry.name), "client");
      if (!meta.guid) continue;
      if (!clientGuidOwners.has(meta.guid)) clientGuidOwners.set(meta.guid, new Set());
      clientGuidOwners.get(meta.guid)!.add(entry.name);
    }
  }
  for (const [guid, owners] of clientGuidOwners) {
    if (owners.size > 1) duplicateClientMods.push({ declaredName: guid, mods: [...owners] });
  }

  return { clientFileConflicts, duplicateServerNames, duplicateClientMods };
}

// Resolve o caminho real de um arquivo rastreado por manifesto: tudo que começa com
// "user/" pertence ao lado do servidor (serverRoot); o resto (BepInEx/, ou qualquer
// arquivo solto que sobrou na raiz do mod) pertence ao lado do client (clientRoot).
// Nas instalações não-divididas (o caso comum) clientRoot === serverRoot, então isso
// não muda nada — só importa quando as duas pastas são diferentes de verdade.
function resolveManifestFilePath(clientRoot: string, serverRoot: string, relPath: string): string {
  const base = relPath.toLowerCase().startsWith("user/") ? serverRoot : clientRoot;
  return path.join(base, relPath);
}

/**
 * Depois de apagar um arquivo solto, apaga as pastas que ficaram vazias,
 * subindo até dois níveis abaixo da raiz (user/patchers, BepInEx/config...),
 * que ficam. Uma pasta vazia em user/patchers/<GUID> derruba o servidor do SPT
 * 4 (relato do urmom2221 com o ISB Special Forces): o arquivo saía, a pasta não.
 */
export function podarPastasVazias(dir: string, raizes: string[]): void {
  const ordenadas = [...new Set(raizes.map((r) => path.resolve(r)))].sort((a, b) => b.length - a.length);
  let atual = path.resolve(dir);
  for (let i = 0; i < 30; i++) {
    const raiz = ordenadas.find((r) => atual.startsWith(r + path.sep));
    if (!raiz) return;
    if (path.relative(raiz, atual).split(path.sep).filter(Boolean).length < 3) return;
    try {
      if (fs.readdirSync(atual).length > 0) return;
      fs.rmdirSync(atual);
    } catch {
      return;
    }
    atual = path.dirname(atual);
  }
}

function apagarArquivoSolto(clientRoot: string, serverRoot: string, relPath: string): boolean {
  const alvo = resolveManifestFilePath(clientRoot, serverRoot, relPath);
  if (!fs.existsSync(alvo)) {
    podarPastasVazias(path.dirname(alvo), [clientRoot, serverRoot]);
    return false;
  }
  fs.rmSync(alvo, { force: true });
  podarPastasVazias(path.dirname(alvo), [clientRoot, serverRoot]);
  return true;
}

/**
 * Remove o prepatcher (user/patchers/<GUID>) de um mod de servidor que saiu.
 * Não mexe se outra pasta de mod de servidor, ativa ou desativada, declara o
 * mesmo GUID: aí o prepatcher é dela também. Devolve quantas pastas saíram.
 */
export function removerPatcherDoServidor(serverRoot: string, guid: string | undefined): number {
  if (!guid || !/^[A-Za-z0-9_.-]+$/.test(guid)) return 0;
  const g = guid.toLowerCase();
  for (const partes of [SERVER_MODS_DIR, SERVER_MODS_DISABLED_DIR]) {
    const base = p(serverRoot, partes);
    let nomes: string[] = [];
    try {
      nomes = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const nome of nomes) {
      const pasta = path.join(base, nome);
      try {
        if (!fs.statSync(pasta).isDirectory()) continue;
      } catch {
        continue;
      }
      if (readModMetadata(pasta, "server").guid?.toLowerCase() === g) return 0;
    }
  }
  let removidas = 0;
  const base = p(serverRoot, SERVER_PATCHERS_DIR);
  let entradas: fs.Dirent[] = [];
  try {
    entradas = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entradas) {
    if (!e.isDirectory() || e.name.toLowerCase() !== g) continue;
    fs.rmSync(path.join(base, e.name), { recursive: true, force: true });
    removidas++;
  }
  return removidas;
}

export function scanMods(clientRoot: string, serverRoot: string): ModInfo[] {
  const registry = loadRegistry(clientRoot);
  const registryIds = new Set(registry.map((r) => r.id));
  const aliases = loadAliases(clientRoot);
  // Casamentos que a checagem de atualização já fez. Mod instalado à mão que
  // foi reconhecido na fonte ganha o id dali: é o que dá categoria e "Abrir
  // página do mod" a quem nunca instalou nada pelo app.
  const casamentos = loadForgeMatchCache(clientRoot);
  const mods: ModInfo[] = [];

  // Resolve o nome de exibição de um mod "ligado" (ex: arquivo solto do mesmo install) —
  // usado tanto pra mostrar um indicativo na lista quanto pro diálogo de confirmação antes
  // de remover avisar que o outro também vai junto.
  function resolveLinkedName(linkedModId: string | undefined): string | undefined {
    if (!linkedModId) return undefined;
    const linkedEntry = registry.find((r) => r.id === linkedModId);
    if (!linkedEntry) return undefined;
    return aliases[linkedModId] ?? linkedEntry.displayName;
  }

  function pushMod(id: string, cleanName: string, type: ModType, enabled: boolean, loadOrder: number, modPath?: string) {
    // O type já diz de que lado o mod está, então o parser de client nunca roda
    // num DLL de server (ver o comentário do LadoDoMod). "hybrid" fica em "auto":
    // nesse caso o mod tem as duas metades e qualquer um dos dois pode acertar.
    const metadata = modPath ? readModMetadata(modPath, type === "server" || type === "client" ? type : "auto") : {};
    // Busca por id + tipo: com Wedge servidor e Wedge cliente no registro, procurar só
    // pelo id devolveria a entrada errada pra uma das duas linhas.
    const registryEntry = registry.find((r) => r.id === id && r.type === type);
    mods.push({
      id,
      name: aliases[id] ?? cleanName,
      originalName: cleanName,
      type,
      enabled,
      installedManually: !registryIds.has(id),
      loadOrder,
      // Versão: quando o mod foi instalado PELO APP, a versão que a fonte
      // informou ganha da lida do DLL.
      //
      // O motivo é que as duas nem sempre coincidem: autor que esquece de subir
      // o número dentro do assembly, ou que versiona o DLL separado do pacote,
      // faz o app comparar um valor com o outro e concluir que há atualização
      // pendente pra sempre. Era o relato do mozekuma: o aviso voltava mesmo
      // depois de atualizar, porque atualizar não muda o que está escrito no
      // DLL.
      //
      // Pra mod colocado à mão não existe esse registro, e aí o DLL é a única
      // fonte — continua valendo como antes.
      //
      // Acima de tudo, a versão que a pessoa informou ao vincular o mod à mão:
      // é a única fonte pra mod que não declara versão nenhuma.
      version:
        casamentos[cleanName]?.version ??
        (registryEntry?.source === "archive-install" && registryEntry.forgeVersion
          ? registryEntry.forgeVersion
          : metadata.version ?? registryEntry?.forgeVersion),
      versionManual: casamentos[cleanName]?.version ? true : undefined,
      forgeLinkManual: casamentos[cleanName]?.manual?.[activeSource.key] ? true : undefined,
      // Autor segue a regra antiga: o DLL primeiro. Nome de autor não muda a
      // cada versão, então não gera o mesmo falso positivo.
      author: metadata.author ?? registryEntry?.forgeAuthor,
      // O GUID que a PRÓPRIA Forge nos deu na instalação vem primeiro: é o identificador
      // dela, e é o que os filtros da API entendem. O GUID lido da DLL (BepInPlugin) é
      // do runtime do mod e nem sempre é o mesmo — serve de plano B pra quem foi
      // instalado por fora do app.
      guid: registryEntry?.forgeGuid ?? metadata.guid,
      dllGuid: metadata.guid,
      // Nome publicado na Forge. Diferente de version/author, ele NÃO entra como
      // fallback do nome exibido: o nome da linha é o da pasta (que o usuário pode
      // ter renomeado), e este aqui serve pra linha-pai da árvore, onde as duas
      // metades de um pacote precisam concordar num rótulo só.
      forgeName: registryEntry?.forgeName,
      // Id deste mod na fonte ATIVA. Serve pra abrir a página dele; o endereço
      // em si não é montado aqui porque a URL precisa do slug ("/mod/902/
      // bigbrain") e o registro não guarda slug — sem ele a fonte devolve 404.
      // Quem resolve isso é o openForgeModPage, perguntando à API na hora.
      //
      // Só vale quando o id gravado é DESTA fonte: ids não são intercambiáveis,
      // e o da outra levaria a um mod diferente.
      forgeModId: casamentos[cleanName]?.manual?.[activeSource.key]
        ? idDoCasamento(casamentos, cleanName)
        : registryEntry?.forgeId && registryEntry.forgeSourceKey === activeSource.key
          ? registryEntry.forgeId
          : idDoCasamento(casamentos, cleanName),
      sptVersion: metadata.sptVersion,
      clientLoader: metadata.clientLoader,
      requiresGuids: metadata.requiresGuids,
      packageId: registryEntry?.packageId,
      installedAt: registryEntry?.installedAt,
      linkedModName: resolveLinkedName(registryEntry?.linkedModId)
    });
  }

  // Server mods (ativos)
  const serverDir = p(serverRoot, SERVER_MODS_DIR);
  if (fs.existsSync(serverDir)) {
    for (const entry of fs.readdirSync(serverDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const { order, cleanName } = stripLoadOrderPrefix(entry.name);
      pushMod(entry.name, cleanName, "server", true, order, path.join(serverDir, entry.name));
    }
  }

  // Server mods (desabilitados)
  const serverDisabledDir = p(serverRoot, SERVER_MODS_DISABLED_DIR);
  if (fs.existsSync(serverDisabledDir)) {
    for (const entry of fs.readdirSync(serverDisabledDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const { order, cleanName } = stripLoadOrderPrefix(entry.name);
      pushMod(entry.name, cleanName, "server", false, order, path.join(serverDisabledDir, entry.name));
    }
  }

  // Client mods (ativos) — plugins soltos (.dll) ou em subpastas
  const clientDir = p(clientRoot, CLIENT_PLUGINS_DIR);
  if (fs.existsSync(clientDir)) {
    const companions = listCompanionFolderNames(clientDir);
    for (const entry of fs.readdirSync(clientDir, { withFileTypes: true })) {
      if (isProtectedClientEntry(entry.name)) continue; // core da própria SPT — nunca é um mod
      // pasta de dados de um .dll solto de mesmo nome: pertence a ele, não é mod à parte
      if (entry.isDirectory() && companions.has(entry.name.toLowerCase())) continue;
      if (entry.name.endsWith(".dll") || entry.isDirectory()) {
        pushMod(entry.name, entry.name.replace(/\.dll$/i, ""), "client", true, 0, path.join(clientDir, entry.name));
      }
    }
  }

  // Client mods (desabilitados)
  const clientDisabledDir = p(clientRoot, CLIENT_PLUGINS_DISABLED_DIR);
  if (fs.existsSync(clientDisabledDir)) {
    const companions = listCompanionFolderNames(clientDisabledDir);
    for (const entry of fs.readdirSync(clientDisabledDir, { withFileTypes: true })) {
      if (isProtectedClientEntry(entry.name)) continue; // core da própria SPT — nunca é um mod
      // pasta de dados de um .dll solto de mesmo nome: pertence a ele, não é mod à parte
      if (entry.isDirectory() && companions.has(entry.name.toLowerCase())) continue;
      if (entry.name.endsWith(".dll") || entry.isDirectory()) {
        pushMod(entry.name, entry.name.replace(/\.dll$/i, ""), "client", false, 0, path.join(clientDisabledDir, entry.name));
      }
    }
  }

  // Mods "órfãos" rastreados por manifesto (arquivos sem pasta nomeada própria) — não suportam
  // habilitar/desabilitar, mas aparecem na lista e podem ser removidos de forma limpa.
  const manifest = loadManifest(clientRoot);
  // Ids dos mods "de verdade" (com pasta própria) já listados acima.
  const namedModIds = new Set(mods.map((m) => m.id));
  for (const [manifestId, files] of Object.entries(manifest)) {
    const stillExists = files.some((relPath) => fs.existsSync(resolveManifestFilePath(clientRoot, serverRoot, relPath)));
    if (!stillExists) continue; // arquivos já não existem mais (removidos por fora) — não mostra fantasma
    const registryEntry = registry.find((r) => r.id === manifestId);

    // Quando esses arquivos soltos vieram do mesmo arquivo de um único mod nomeado,
    // não são um item separado do ponto de vista de quem usa — são parte daquele mod.
    // Some da lista (evita a linha duplicada tipo "DynamicMaps" + "DynamicMaps-1.1.3")
    // e a remoção do mod leva esses arquivos junto (ver uninstallMod).
    // Se o mod ligado não existir mais, o órfão VOLTA a aparecer — senão viraria
    // arquivo invisível e impossível de remover pelo app.
    const linkedTo = registryEntry?.linkedModIds ?? (registryEntry?.linkedModId ? [registryEntry.linkedModId] : []);
    if (linkedTo.length > 0 && linkedTo.some((id) => namedModIds.has(id))) continue;

    // Vínculo implícito: órfão com o mesmo nome de exibição de um mod que existe é,
    // na prática, sobra daquele mod. Cobre instalações feitas antes do vínculo
    // explícito existir — sem isso, elas ficam duplicando a linha do mod pra sempre.
    const displayName = registryEntry?.displayName;
    if (displayName && namedModIds.has(displayName)) continue;

    // O nome do órfão costuma vir do arquivo baixado, com versão colada
    // ("MergeConsumables.1.5.4"), enquanto o mod se chama "MergeConsumables". Comparar
    // as formas limpas liga os dois e tira a linha duplicada da lista.
    if (displayName) {
      const cleanedVariants = stripFolderNameNoise(displayName).map((v) => v.toLowerCase());
      const namedLower = new Map([...namedModIds].map((id) => [id.toLowerCase(), id]));
      if (cleanedVariants.some((v) => namedLower.has(v))) continue;
    }

    mods.push({
      id: manifestId,
      name: aliases[manifestId] ?? registryEntry?.displayName ?? manifestId,
      originalName: registryEntry?.displayName ?? manifestId,
      type: registryEntry?.type ?? "hybrid",
      enabled: true,
      installedManually: false,
      loadOrder: 99,
      installedAt: registryEntry?.installedAt,
      manifestOnly: true,
      linkedModName: resolveLinkedName(registryEntry?.linkedModId)
    });
  }

  // Pacote INFERIDO, pra mods que já estavam instalados antes do vínculo existir.
  //
  // Sinal: a mesma pasta aparecendo dos dois lados (user/mods/Wedge + BepInEx/plugins/Wedge).
  // Autor de mod nomeia a pasta com o nome do mod, então dois mods DIFERENTES com nome de
  // pasta idêntico é bem improvável — conferido numa instalação real de 136 mods, onde os
  // 8 pares nessa situação eram todos o mesmo mod.
  //
  // O id começa com "inferred:" de propósito: é palpite, não registro, então não é gravado
  // em disco e some se a pasta for renomeada. Se errar, desfazer é só alternar de novo.
  // A chave ignora separadores e o sufixo que indica O PAPEL da parte, não o mod:
  // "MoreBotsServer" + "MoreBotsAPI" -> "morebots"; "MergeConsumablesServer" +
  // "MergeConsumables" -> "mergeconsumables". Conferido contra 9 pares reais de uma
  // instalação de verdade — todos agruparam, e pares que NÃO são o mesmo mod
  // ("WTT-ServerCommonLib" e "WTT-ClientCommonLib") continuaram separados, porque o
  // sufixo removido é só o do fim.
  const packageBaseKey = (folderName: string): string => {
    let key = folderName.toLowerCase().replace(/[-._\s]/g, "");
    for (const suffix of ["serverside", "clientside", "backend", "server", "client", "api"]) {
      if (key.endsWith(suffix) && key.length > suffix.length + 2) {
        key = key.slice(0, -suffix.length);
        break;
      }
    }
    return key;
  };

  // Antes do palpite por nome: partes que declaram a MESMA identidade de fonte
  // (mesma fonte + mesmo id numérico) são o mesmo mod por registro, não por
  // suposição. Isso reúne partes cujos packageId divergiram — reinstalar só uma
  // metade gravava um id novo, e antes disso as duas ficavam órfãs uma da outra.
  //
  // Vem primeiro porque é evidência mais forte que nome parecido, e o laço de
  // baixo já pula quem tem packageId.
  const bySourceIdentity = new Map<string, ModInfo[]>();
  for (const mod of mods) {
    if (mod.manifestOnly) continue;
    const entry = registry.find((e) => e.id === mod.id && e.type === mod.type);
    if (!entry?.forgeId || !entry.forgeSourceKey) continue;
    const key = `src:${entry.forgeSourceKey}:${entry.forgeId}`;
    if (!bySourceIdentity.has(key)) bySourceIdentity.set(key, []);
    bySourceIdentity.get(key)!.push(mod);
  }
  for (const [key, group] of bySourceIdentity) {
    if (group.length < 2) continue;
    for (const mod of group) {
      mod.packageId = key;
      mod.packageSiblings = group
        .filter((other) => !(other.id === mod.id && other.type === mod.type))
        .map((other) => ({ id: other.id, type: other.type }));
    }
  }

  const byFolderName = new Map<string, ModInfo[]>();
  for (const mod of mods) {
    if (mod.packageId || mod.manifestOnly) continue;
    const key = packageBaseKey(mod.id);
    if (!key) continue;
    if (!byFolderName.has(key)) byFolderName.set(key, []);
    byFolderName.get(key)!.push(mod);
  }
  for (const [key, group] of byFolderName) {
    const tiposDistintos = new Set(group.map((m) => m.type));
    if (group.length >= 2 && tiposDistintos.size >= 2) {
      for (const mod of group) {
        mod.packageId = `inferred:${key}`;
        // Guarda quem são as outras partes: os nomes podem diferir, então o toggle não
        // tem como redescobrir isso sozinho.
        mod.packageSiblings = group
          .filter((other) => !(other.id === mod.id && other.type === mod.type))
          .map((other) => ({ id: other.id, type: other.type }));
      }
    }
  }

  // O mesmo mod nas duas pastas, ativa e desativada (relato do Borisott: um
  // desativar em massa que parou no meio, seguido de mover pastas na mão). As
  // duas cópias têm o mesmo nome e o mesmo tipo, e o resto do app as tratava
  // como uma coisa só: viravam "partes" da mesma linha, e remover a cópia
  // desativada levava a ativa junto. Marcadas, cada cópia vira linha própria e
  // as ações tocam só nela.
  const estados = new Map<string, Set<boolean>>();
  for (const m of mods) {
    if (m.manifestOnly) continue;
    const k = `${m.type}:${m.id}`;
    estados.set(k, (estados.get(k) ?? new Set()).add(m.enabled));
  }
  for (const m of mods) {
    if (!m.manifestOnly && estados.get(`${m.type}:${m.id}`)?.size === 2) m.duplicateOnDisk = true;
  }

  return mods.sort((a, b) => a.loadOrder - b.loadOrder || a.name.localeCompare(b.name));
}

// --- Instalar mod a partir de um .zip ou .7z ---
export interface InstallResult {
  success: boolean;
  message: string;
  needsConfirmation?: boolean;
  tmpDir?: string;
  rootEntries?: string[];
  archivePath?: string;
}

export async function installModFromArchive(
  clientRoot: string,
  serverRoot: string,
  archivePath: string,
  preferredDisplayName?: string,
  forgeInfo?: ForgeInstallInfo
): Promise<InstallResult> {
  const tmpExtractDir = path.join(clientRoot, ".tmp-mod-extract-" + Date.now());
  try {
    ensureDir(tmpExtractDir);
    await extractArchive(archivePath, tmpExtractDir);

    const mergeRoot = findMergeRoot(tmpExtractDir);

    if (mergeRoot) {
      return performMerge(clientRoot, serverRoot, mergeRoot, archivePath, tmpExtractDir, preferredDisplayName, forgeInfo);
    }

    // Caso 2: zip contém DLLs soltas ou uma única pasta -> tentar identificar client vs server
    const dllFiles = findFilesRecursive(tmpExtractDir, ".dll");
    const hasPackageJson = findFilesRecursive(tmpExtractDir, "package.json").length > 0;

    let destBase: string;
    let modId: string;
    let type: ModType;

    if (hasPackageJson && dllFiles.length === 0) {
      // Server mod: assume que a raiz extraída (ou sua única subpasta) é a pasta do mod
      const rootEntries = fs.readdirSync(tmpExtractDir, { withFileTypes: true });
      const singleDir = rootEntries.length === 1 && rootEntries[0].isDirectory() ? rootEntries[0].name : null;
      const sourceDir = singleDir ? path.join(tmpExtractDir, singleDir) : tmpExtractDir;
      modId = singleDir ?? path.parse(archivePath).name;
      destBase = p(serverRoot, SERVER_MODS_DIR);
      ensureDir(destBase);
      const serverDest = path.join(destBase, modId);
      copyRecursive(sourceDir, serverDest);
      const verification = verifyCopyRecursive(sourceDir, serverDest);
      if (!verification.ok) {
        cleanup(tmpExtractDir);
        return { success: false, message: `Incomplete installation: file not confirmed at destination (${verification.missing}).` };
      }
      type = "server";
    } else if (dllFiles.length > 0) {
      // Client mod: copia pasta (ou soltas) pra BepInEx/plugins
      destBase = p(clientRoot, CLIENT_PLUGINS_DIR);
      ensureDir(destBase);
      const rootEntries = fs.readdirSync(tmpExtractDir, { withFileTypes: true });
      const singleDir = rootEntries.length === 1 && rootEntries[0].isDirectory() ? rootEntries[0].name : null;
      if (singleDir) {
        modId = singleDir;
        const clientDest = path.join(destBase, singleDir);
        copyRecursive(path.join(tmpExtractDir, singleDir), clientDest);
        const verification = verifyCopyRecursive(path.join(tmpExtractDir, singleDir), clientDest);
        if (!verification.ok) {
          cleanup(tmpExtractDir);
          return { success: false, message: `Incomplete installation: file not confirmed at destination (${verification.missing}).` };
        }
      } else {
        modId = path.parse(archivePath).name;
        const clientDest = path.join(destBase, modId);
        copyRecursive(tmpExtractDir, clientDest);
        const verification = verifyCopyRecursive(tmpExtractDir, clientDest);
        if (!verification.ok) {
          cleanup(tmpExtractDir);
          return { success: false, message: `Incomplete installation: file not confirmed at destination (${verification.missing}).` };
        }
      }
      type = "client";
    } else {
      // Estrutura não reconhecida (sem DLL, sem package.json, sem pasta user/BepInEx em
      // nenhum nível). Em vez de rejeitar de cara, devolve o conteúdo da raiz pro usuário
      // decidir — NÃO limpa a pasta temporária aqui, pra reaproveitar a mesma extração se
      // ele escolher continuar, em vez de precisar selecionar o arquivo de novo.
      const rootEntries = fs
        .readdirSync(tmpExtractDir, { withFileTypes: true })
        .map((e) => e.name + (e.isDirectory() ? "/" : ""));
      return {
        success: false,
        needsConfirmation: true,
        tmpDir: tmpExtractDir,
        rootEntries,
        archivePath,
        message: "Unusual file structure: found no DLL, package.json, or user/BepInEx folder."
      };
    }

    cleanup(tmpExtractDir);
    addToRegistry(clientRoot, {
      id: modId,
      displayName: modId,
      type,
      installedAt: new Date().toISOString(),
      source: "archive-install",
      forgeName: forgeInfo?.name,
      forgeAuthor: forgeInfo?.author,
      forgeVersion: forgeInfo?.version,
      forgeGuid: forgeInfo?.guid,
      forgeId: forgeInfo?.id,
      forgeSourceKey: forgeInfo?.id ? activeSource.key : undefined
    });
    return { success: true, message: `Mod "${modId}" installed and verified as a ${type === "server" ? "server mod" : "client mod"}.` };
  } catch (err) {
    cleanup(tmpExtractDir);
    return { success: false, message: "Error installing: " + (err as Error).message };
  }
}

/**
 * Copia o conteúdo de `mergeRoot` (uma pasta que já tem "user/" e/ou "BepInEx/" dentro,
 * seja porque foi auto-detectada, seja porque o usuário confirmou uma estrutura incomum)
 * pra dentro da instância SPT, registra cada mod encontrado individualmente, e rastreia
 * qualquer arquivo "solto" por manifesto. Compartilhada entre o fluxo normal de
 * instalação e a confirmação manual de estrutura incomum.
 *
 * Quando a instância é "dividida" (clientRoot !== serverRoot), a cópia é dividida também:
 * tudo que está dentro de "user/" vai pro serverRoot, e o resto (BepInEx/ e qualquer
 * arquivo solto na raiz do mod) vai pro clientRoot. Em instâncias normais (a grande
 * maioria) clientRoot e serverRoot são a mesma pasta, então isso não muda nada na prática.
 */
/**
 * Alguns mods empacotam a parte de servidor dentro de uma pasta-embrulho (quase sempre
 * chamada "SPT"), lado a lado com o BepInEx solto na raiz:
 *
 *   BepInEx/plugins/FooClient/     <- direto na raiz
 *   SPT/user/mods/Foo/             <- embrulhado
 *
 * Como existe "BepInEx" na raiz, findMergeRoot para ali e nunca entra no embrulho —
 * então a parte de servidor não era reconhecida (ficava sem registro, aparecendo como
 * "instalado manualmente") e, numa instalação não-dividida, ainda era copiada pro lugar
 * errado (<raiz>/SPT/user/mods em vez de <raiz>/user/mods).
 *
 * Aqui a gente achata esses embrulhos ANTES da mesclagem, movendo "user"/"BepInEx" de
 * dentro deles pra raiz da extração. Assim o resto da lógica funciona sem saber que o
 * embrulho existiu. É tudo dentro da pasta temporária, então mover é barato.
 */
export function flattenWrapperDirs(mergeRoot: string): void {
  for (const entry of fs.readdirSync(mergeRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const lower = entry.name.toLowerCase();
    if (lower === "user" || lower === "bepinex") continue; // já está no lugar certo

    const wrapperPath = path.join(mergeRoot, entry.name);
    const inner = fs.readdirSync(wrapperPath, { withFileTypes: true });
    const relevant = inner.filter(
      (e) => e.isDirectory() && (e.name.toLowerCase() === "user" || e.name.toLowerCase() === "bepinex")
    );
    if (relevant.length === 0) continue; // não é embrulho, é conteúdo do mod mesmo

    for (const folder of relevant) {
      const from = path.join(wrapperPath, folder.name);
      const to = path.join(mergeRoot, folder.name);
      if (fs.existsSync(to)) {
        // Já existe na raiz (ex: BepInEx nos dois lugares) — funde em vez de sobrescrever.
        copyRecursive(from, to);
        fs.rmSync(from, { recursive: true, force: true });
      } else {
        fs.renameSync(from, to);
      }
    }
    // Remove o embrulho se não sobrou nada dentro dele.
    if (fs.readdirSync(wrapperPath).length === 0) {
      fs.rmSync(wrapperPath, { recursive: true, force: true });
    }
  }
}

/** Pastas do SPT dentro de um pacote, escritas como ele as procura. */
const PASTAS_DO_SPT: Record<string, string[]> = {
  BepInEx: ["plugins", "patchers", "config"],
  user: ["mods", "patchers"]
};

/**
 * Acerta maiúsculas e minúsculas das pastas do SPT num pacote já extraído. O zip do
 * Quest Tracker 1.7.0 traz "BepInEx/Plugins": no Windows é a mesma pasta, mas no
 * Linux é outra, o mod ia pra lá, o jogo não lia e a lista mostrava um item sem nome.
 * No Windows, só evita que os arquivos dele pareçam avulsos na comparação de caminhos.
 */
function acertarCaixa(mergeRoot: string): void {
  const acertar = (dir: string, certo: string) => {
    // Pelos nomes listados, e não por existsSync: no Windows ele acharia a pasta
    // com o nome errado, e juntar uma pasta com ela mesma apagaria tudo.
    const pastas = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    let jaExiste = pastas.includes(certo);
    for (const nome of pastas) {
      if (nome === certo || nome.toLowerCase() !== certo.toLowerCase()) continue;
      if (jaExiste) {
        copyRecursive(path.join(dir, nome), path.join(dir, certo));
        fs.rmSync(path.join(dir, nome), { recursive: true, force: true });
      } else {
        fs.renameSync(path.join(dir, nome), path.join(dir, certo));
        jaExiste = true;
      }
    }
    return jaExiste;
  };
  for (const [raiz, filhas] of Object.entries(PASTAS_DO_SPT)) {
    if (acertar(mergeRoot, raiz)) for (const filha of filhas) acertar(path.join(mergeRoot, raiz), filha);
  }
}

function performMerge(
  clientRoot: string,
  serverRoot: string,
  mergeRoot: string,
  archivePath: string,
  tmpExtractDir: string,
  preferredDisplayName?: string,
  forgeInfo?: ForgeInstallInfo
): InstallResult {
  flattenWrapperDirs(mergeRoot);
  acertarCaixa(mergeRoot);
  const mergeEntries = fs.readdirSync(mergeRoot, { withFileTypes: true });
  const hasUserFolder = mergeEntries.some((e) => e.isDirectory() && e.name.toLowerCase() === "user");
  const hasBepInExFolder = mergeEntries.some((e) => e.isDirectory() && e.name.toLowerCase() === "bepinex");

  // Antes de copiar/limpar, anota os nomes das pastas de mod reais que estão vindo
  // (ex: "EpicsAIO" dentro de "user/mods/"), pra registrar cada uma individualmente
  // depois — em vez de perder essa informação assim que a pasta temporária for apagada.
  const serverModNames: string[] = [];
  const clientModNames: string[] = [];
  if (hasUserFolder) {
    const srcModsDir = path.join(mergeRoot, "user", "mods");
    if (fs.existsSync(srcModsDir)) {
      for (const entry of fs.readdirSync(srcModsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) serverModNames.push(entry.name);
      }
    }
  }
  if (hasBepInExFolder) {
    const srcPluginsDir = path.join(mergeRoot, "BepInEx", "plugins");
    if (fs.existsSync(srcPluginsDir)) {
      for (const entry of fs.readdirSync(srcPluginsDir, { withFileTypes: true })) {
        if (isProtectedClientEntry(entry.name)) continue; // nunca registra o core da própria SPT como mod
        if (entry.isDirectory() || entry.name.endsWith(".dll")) clientModNames.push(entry.name);
      }
    }
  }

  // Qualquer arquivo que não caia dentro de uma dessas pastas nomeadas é "órfão" —
  // ex: algo solto direto em user/ ou BepInEx/ fora de mods/plugins. Rastreamos esses
  // caminhos num manifesto antes de apagar a pasta temporária, pra não perder o rastro.
  const allCopiedFiles = listFilesRelative(mergeRoot);
  const attributedPrefixes = [
    ...serverModNames.map((name) => `user/mods/${name}/`),
    ...clientModNames.map((name) => `BepInEx/plugins/${name}/`)
  ];
  const attributedExactFiles = new Set(clientModNames.map((name) => `BepInEx/plugins/${name}`));
  const orphanFiles = allCopiedFiles.filter(
    (f) =>
      !attributedExactFiles.has(f) &&
      !attributedPrefixes.some((prefix) => f.startsWith(prefix)) &&
      // Nunca rastrear o core da SPT: além de não ser copiado, se entrasse no manifesto
      // remover o mod apagaria o núcleo do client.
      !isProtectedInstancePath(f)
  );

  // Cópia dividida: "user/" vai pro serverRoot, o resto (BepInEx/ e qualquer arquivo
  // solto na raiz) vai pro clientRoot. Quando as duas raízes são a mesma pasta, dá
  // exatamente no mesmo resultado de sempre.
  const userSrc = path.join(mergeRoot, "user");
  if (hasUserFolder) {
    copyRecursive(userSrc, path.join(serverRoot, "user"));
    const verification = verifyCopyRecursive(userSrc, path.join(serverRoot, "user"));
    if (!verification.ok) {
      cleanup(tmpExtractDir);
      return { success: false, message: `Incomplete installation: file not confirmed at destination (${verification.missing}).` };
    }
  }
  const skippedCoreFiles: string[] = [];
  for (const entry of mergeEntries) {
    if (entry.name.toLowerCase() === "user") continue; // já tratado acima
    const srcPath = path.join(mergeRoot, entry.name);
    const destPath = path.join(clientRoot, entry.name);
    if (entry.isDirectory()) {
      copyRecursiveProtected(srcPath, destPath, entry.name, skippedCoreFiles);
      const verification = verifyCopyRecursive(srcPath, destPath, skippedCoreFiles, entry.name);
      if (!verification.ok) {
        cleanup(tmpExtractDir);
        return { success: false, message: `Incomplete installation: file not confirmed at destination (${verification.missing}).` };
      }
    } else if (!isProtectedInstancePath(entry.name)) {
      ensureDir(clientRoot);
      _copiarArquivo(srcPath, destPath);
    } else {
      skippedCoreFiles.push(entry.name);
    }
  }

  cleanup(tmpExtractDir);
  const mergedType: ModType = hasUserFolder && hasBepInExFolder ? "hybrid" : hasUserFolder ? "server" : hasBepInExFolder ? "client" : "unknown";

  // Se der pra saber com certeza que o(s) arquivo(s) solto(s) pertencem a um único mod
  // nomeado desse mesmo install (o caso comum: um .cfg avulso ao lado da pasta real do
  // plugin), a gente liga os dois — remover um remove o outro, pra nunca sobrar lixo nem
  // "quebrar" o mod por remover só a metade. Se tiver mais de um mod nomeado no mesmo
  // install, não dá pra saber a qual pertence, então não liga nenhum.
  const orphanId = orphanFiles.length > 0 ? "hybrid-manifest-" + Date.now() : undefined;
  // Os arquivos soltos pertencem ao PACOTE, não a um mod específico — um arquivo pode
  // instalar a parte de servidor e a de cliente ao mesmo tempo (ex: mpstark-dynamicmaps
  // + DynamicMaps) e o config solto é dos dois. Por isso todo mod nomeado desse mesmo
  // arquivo aponta pros arquivos soltos, e eles só somem quando o ÚLTIMO deles sai.
  const allNamedModIds = [...serverModNames, ...clientModNames];

  // Todas as partes vindas deste mesmo arquivo compartilham um id de pacote — é o que
  // permite tratar "Wedge servidor" e "Wedge cliente" como um mod só depois.
  //
  // Quando o mod veio de uma fonte, o id sai da IDENTIDADE dela (fonte + id numérico)
  // em vez de um aleatório. A diferença aparece na reinstalação: instalar o pacote
  // hoje e reinstalar só a metade client daqui a um mês gerava um id novo, e as duas
  // metades se desgrudavam. Derivando da fonte, elas se reencontram sozinhas.
  //
  // A fonte entra na chave porque ids não são intercambiáveis entre fontes — o 791 do
  // sp-mod não é necessariamente o 791 de outra.
  //
  // Instalação por arquivo solto não tem identidade nenhuma, e aí o aleatório continua
  // sendo o certo: é a única forma de dizer "estas partes vieram juntas".
  const packageId = forgeInfo?.id
    ? `src:${activeSource.key}:${forgeInfo.id}`
    : `pkg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // A identidade vinda da Forge vale pro PACOTE, não pra uma parte só: as duas
  // metades saíram da mesma página. Sem gravar aqui, o caminho de várias partes
  // — justamente onde a linha-pai da árvore precisa de um rótulo comum — ficava
  // sem forgeName, enquanto a instalação de parte única gravava normalmente.
  const forgeFields = {
    forgeName: forgeInfo?.name,
    forgeAuthor: forgeInfo?.author,
    forgeVersion: forgeInfo?.version,
    forgeGuid: forgeInfo?.guid,
    forgeId: forgeInfo?.id,
    // O id só vale dentro da fonte de onde veio — guardar de qual fonte evita
    // que um id da Forge Alt seja lido como se fosse do sp-mod.
    forgeSourceKey: forgeInfo?.id ? activeSource.key : undefined
  };

  for (const name of serverModNames) {
    addToRegistry(clientRoot, {
      id: name,
      displayName: name,
      type: "server",
      installedAt: new Date().toISOString(),
      source: "archive-install",
      packageId,
      linkedModId: orphanId,
      ...forgeFields
    });
  }
  for (const name of clientModNames) {
    addToRegistry(clientRoot, {
      id: name,
      displayName: name,
      type: "client",
      installedAt: new Date().toISOString(),
      source: "archive-install",
      packageId,
      linkedModId: orphanId,
      ...forgeFields
    });
  }
  if (orphanId) {
    // Reinstalar o mesmo mod não pode empilhar entradas: o id do órfão é baseado em
    // timestamp, então cada instalação criava mais uma. Remove as anteriores do mesmo
    // pacote antes de registrar a nova.
    const orphanDisplayName = preferredDisplayName ?? path.parse(archivePath).name;
    for (const previous of loadRegistry(clientRoot)) {
      const isSamePackageOrphan =
        previous.id.startsWith("hybrid-manifest-") && previous.displayName === orphanDisplayName;
      if (isSamePackageOrphan) {
        removeManifestEntry(clientRoot, previous.id);
        removeFromRegistry(clientRoot, previous.id);
      }
    }

    // Registra como um mod "órfão" rastreado por manifesto — não tem pasta própria pra
    // habilitar/desabilitar, mas pelo menos aparece na lista e pode ser removido de forma limpa.
    addManifestEntry(clientRoot, orphanId, orphanFiles);
    addToRegistry(clientRoot, {
      id: orphanId,
      displayName: preferredDisplayName ?? path.parse(archivePath).name,
      type: mergedType,
      installedAt: new Date().toISOString(),
      source: "archive-install",
      linkedModIds: allNamedModIds,
      ...forgeFields
    });
  }
  // --- Reconciliação com o que já estava instalado -------------------------
  //
  // Só roda em ATUALIZAÇÃO (quando o chamador diz o que existia antes). Resolve
  // dois problemas relatados que têm a mesma raiz: a instalação escrevia sem
  // olhar o estado anterior.
  const reconciliado = reconciliarComAnterior(
    clientRoot,
    serverRoot,
    forgeInfo?.previous ?? [],
    [
      ...serverModNames.map((id) => ({ id, type: "server" as ModType })),
      ...clientModNames.map((id) => ({ id, type: "client" as ModType }))
    ]
  );

  if (skippedCoreFiles.length > 0) {
    return {
      success: true,
      message: `Mod installed. ${skippedCoreFiles.length} SPT core file(s) shipped inside the package were skipped, to avoid breaking the installation.`
    };
  }
  if (reconciliado.pastasAntigasRemovidas > 0) {
    return {
      success: true,
      message: `Mod updated (${reconciliado.pastasAntigasRemovidas} folder(s) from the previous version removed).`
    };
  }
  if (reconciliado.mantidasDesabilitadas > 0) {
    return { success: true, message: "Mod updated (still disabled)." };
  }
  return { success: true, message: "Mod installed and verified (full structure detected)." };
}

/**
 * Depois de instalar por cima, acerta o que a cópia não sabia fazer.
 *
 * Duas coisas, ambas vindas de relato:
 *
 * 1. Pasta que mudou de nome entre versões. A cópia cria a pasta nova e a antiga
 *    fica lá, então o mod passa a existir duas vezes e o servidor carrega as
 *    duas. O sintoma não aponta pro Manager: o usuário vê o jogo estranho e
 *    culpa o mod.
 *
 * 2. Estado habilitado. A cópia sempre escreve nas pastas de ativos, então
 *    atualizar um mod desabilitado o trazia de volta ligado — quem mantém mods
 *    desligados pra alternar entre perfis via isso acontecer toda vez.
 *
 * A correspondência entre antes e depois é por TIPO, não por nome de pasta:
 * quando o nome muda é justamente o caso 1, e usar o nome como chave perderia
 * exatamente o que queremos resolver.
 */
/**
 * O que já está instalado deste mesmo mod, no formato que a instalação espera.
 *
 * Mora aqui, e não no main, porque cruza duas leituras que vivem neste arquivo:
 * o scan (o que está no disco) e o registro (o que o app instalou, que é onde o
 * id numérico da fonte fica gravado). Expor o registro inteiro pra fora só pra
 * isto aumentaria a superfície sem ganho.
 *
 * A identificação é por id da fonte ou guid. Nome de pasta não serve: o caso
 * que mais importa é justamente o do mod que mudou de pasta entre versões.
 */
export function findPreviousInstall(
  clientRoot: string,
  serverRoot: string,
  forgeInfo: { id?: number; guid?: string }
): { id: string; type: ModType; enabled: boolean }[] {
  if (forgeInfo.id === undefined && !forgeInfo.guid) return [];
  try {
    const doRegistro = new Set(
      loadRegistry(clientRoot)
        .filter((e) => forgeInfo.id !== undefined && e.forgeId === forgeInfo.id)
        .map((e) => `${e.type}:${e.id}`)
    );
    const guid = forgeInfo.guid?.toLowerCase();
    return scanMods(clientRoot, serverRoot)
      .filter((m) => doRegistro.has(`${m.type}:${m.id}`) || (guid !== undefined && m.guid?.toLowerCase() === guid))
      .map((m) => ({ id: m.id, type: m.type, enabled: m.enabled }));
  } catch {
    // Sem o estado anterior a instalação segue como antes: escreve por cima e
    // mantém tudo ligado. Pior que o ideal, melhor que não instalar.
    return [];
  }
}

export function reconciliarComAnterior(
  clientRoot: string,
  serverRoot: string,
  anteriores: { id: string; type: ModType; enabled: boolean }[],
  novos: { id: string; type: ModType }[]
): { pastasAntigasRemovidas: number; mantidasDesabilitadas: number } {
  let pastasAntigasRemovidas = 0;
  let mantidasDesabilitadas = 0;
  if (anteriores.length === 0) return { pastasAntigasRemovidas, mantidasDesabilitadas };

  const novosPorTipo = new Map<ModType, string[]>();
  for (const n of novos) {
    novosPorTipo.set(n.type, [...(novosPorTipo.get(n.type) ?? []), n.id]);
  }

  for (const anterior of anteriores) {
    const idsNovos = novosPorTipo.get(anterior.type) ?? [];
    if (idsNovos.length === 0) continue; // esta metade não veio no pacote novo

    // O estado anterior vale pra esta metade: se estava desligada, volta a ficar.
    if (!anterior.enabled) {
      for (const idNovo of idsNovos) {
        const origem = resolveModPath(clientRoot, serverRoot, { id: idNovo, type: anterior.type, enabled: true });
        const destino = resolveModPath(clientRoot, serverRoot, { id: idNovo, type: anterior.type, enabled: false });
        if (!fs.existsSync(origem)) continue;
        try {
          ensureDir(path.dirname(destino));
          // Já existir no destino significa sobra de uma instalação anterior:
          // a versão nova é a que vale.
          if (fs.existsSync(destino)) fs.rmSync(destino, { recursive: true, force: true });
          fs.renameSync(origem, destino);
          mantidasDesabilitadas++;
        } catch {
          // Não conseguir desabilitar não pode invalidar a instalação: o mod
          // está lá e funcionando, só ligado.
        }
      }
    }

    // Pasta antiga com nome diferente da nova: sobra da versão anterior.
    if (idsNovos.includes(anterior.id)) continue;
    for (const habilitado of [true, false]) {
      const antiga = resolveModPath(clientRoot, serverRoot, { id: anterior.id, type: anterior.type, enabled: habilitado });
      if (!fs.existsSync(antiga)) continue;
      try {
        fs.rmSync(antiga, { recursive: true, force: true });
        removeFromRegistry(clientRoot, anterior.id, anterior.type);
        forgetForgeMatch(clientRoot, anterior.id);
        pastasAntigasRemovidas++;
      } catch {
        // Melhor deixar a pasta antiga do que abortar uma atualização que deu certo.
      }
    }
  }

  return { pastasAntigasRemovidas, mantidasDesabilitadas };
}

/**
 * Só aceita operar em pastas que o próprio Manager criou pra extração temporária desta
 * instância — nunca um caminho arbitrário vindo do processo renderer, que não é
 * totalmente confiável pra apagar ou mesclar coisas direto na instância SPT. As pastas
 * temporárias são sempre criadas dentro de clientRoot (ver installModFromArchive acima).
 */
function isOwnTempExtractDir(clientRoot: string, tmpDir: string): boolean {
  const resolved = path.resolve(tmpDir);
  const expectedParent = path.resolve(clientRoot);
  return path.dirname(resolved) === expectedParent && path.basename(resolved).startsWith(".tmp-mod-extract-");
}

// Usada quando o usuário revisa uma estrutura de arquivo incomum e escolhe "Continuar
// mesmo assim" — reaproveita a extração já feita (sem baixar/extrair de novo) e força a
// mesclagem direto na instância SPT.
export function finalizeUnrecognizedInstall(
  clientRoot: string,
  serverRoot: string,
  tmpDir: string,
  archivePath: string,
  preferredDisplayName?: string
): InstallResult {
  if (!isOwnTempExtractDir(clientRoot, tmpDir)) {
    return { success: false, message: "Invalid temporary path." };
  }
  if (!fs.existsSync(tmpDir)) {
    return { success: false, message: "The temporary extraction no longer exists. Try installing the file again." };
  }
  return performMerge(clientRoot, serverRoot, tmpDir, archivePath, tmpDir, preferredDisplayName);
}

// Usada quando o usuário aborta depois de revisar uma estrutura de arquivo incomum.
export function discardPendingInstall(clientRoot: string, tmpDir: string): { success: boolean; message: string } {
  if (!isOwnTempExtractDir(clientRoot, tmpDir)) {
    return { success: false, message: "Invalid temporary path." };
  }
  cleanup(tmpDir);
  return { success: true, message: "Installation cancelled." };
}

// --- Habilitar/desabilitar (move entre pasta ativa e .disabled) ---
/**
 * Move a pasta de um mod entre a pasta ativa e a .disabled. Devolve false quando não há
 * o que mover (não existe na origem, ou o destino já está ocupado).
 */
/** Por que uma pasta de mod não pôde ser movida, em texto pra pessoa. */
function mensagemDeMovimento(id: string, err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code ?? "unknown";
  return `Couldn't move "${id}": it's in use by another program. Close the game, the SPT server and any folder window showing it, then try again. (${code})`;
}

function moveModEntry(clientRoot: string, serverRoot: string, id: string, type: ModType, enable: boolean): boolean {
  const isServer = type === "server";
  const base = isServer ? serverRoot : clientRoot;
  const activeDir = p(base, isServer ? SERVER_MODS_DIR : CLIENT_PLUGINS_DIR);
  const disabledDir = p(base, isServer ? SERVER_MODS_DISABLED_DIR : CLIENT_PLUGINS_DISABLED_DIR);
  const from = enable ? path.join(disabledDir, id) : path.join(activeDir, id);
  const to = enable ? path.join(activeDir, id) : path.join(disabledDir, id);
  if (!fs.existsSync(from) || fs.existsSync(to)) return false;
  ensureDir(enable ? activeDir : disabledDir);
  try {
    fs.renameSync(from, to);
  } catch {
    // Parte irmã presa por outro programa: o mod principal já foi movido; esta
    // fica onde está em vez de derrubar a operação inteira.
    return false;
  }
  return true;
}

/** As outras partes do mesmo pacote (ex: a metade servidor de um mod client+server). */
function findPackageSiblings(clientRoot: string, modId: string, modType: ModType): RegistryEntry[] {
  const registry = loadRegistry(clientRoot);
  const own = registry.find((r) => r.id === modId && r.type === modType);
  if (!own?.packageId) return [];
  // Compara por id + tipo: as duas metades do Wedge têm o mesmo id, e comparar só por id
  // descartaria justamente a outra parte que a gente quer alternar junto.
  return registry.filter(
    (r) => r.packageId === own.packageId && !(r.id === modId && r.type === modType) && !r.id.startsWith("hybrid-manifest-")
  );
}

export function toggleMod(
  clientRoot: string,
  serverRoot: string,
  mod: ModInfo,
  // Trocar de perfil de mods aplica o estado de CADA parte, uma a uma: a cascata
  // aqui faria uma parte arrastar a outra pro estado errado e as duas brigarem.
  cascata = true
): { success: boolean; message: string } {
  if (mod.type === "client" && isProtectedClientEntry(mod.id)) {
    return { success: false, message: "This item is one of SPT's own files (not a mod) and can't be toggled." };
  }

  const isServer = mod.type === "server";
  const base = isServer ? serverRoot : clientRoot;
  const activeDir = p(base, isServer ? SERVER_MODS_DIR : CLIENT_PLUGINS_DIR);
  const disabledDir = p(base, isServer ? SERVER_MODS_DISABLED_DIR : CLIENT_PLUGINS_DISABLED_DIR);
  ensureDir(disabledDir);
  ensureDir(activeDir);

  const from = mod.enabled ? path.join(activeDir, mod.id) : path.join(disabledDir, mod.id);
  const to = mod.enabled ? path.join(disabledDir, mod.id) : path.join(activeDir, mod.id);

  if (!fs.existsSync(from)) {
    return { success: false, message: "Mod file/folder not found: " + from };
  }
  // A mesma pasta já está do outro lado (mod duplicado nas duas pastas): mover
  // falharia no Windows, ou pior, misturaria as duas versões. Explica em vez de
  // tentar.
  if (fs.existsSync(to)) {
    return {
      success: false,
      message: `"${mod.id}" is in both the active and the disabled folder. Remove one of the two copies first.`
    };
  }
  try {
    fs.renameSync(from, to);
  } catch (err) {
    // Pasta presa por outro programa (servidor do SPT aberto, janela do Explorer
    // na pasta, antivírus). Antes isso estourava e, numa ação em massa, parava
    // tudo no meio e deixava os botões travados até reabrir o app.
    return { success: false, message: mensagemDeMovimento(mod.id, err) };
  }

  // A pasta de dados que acompanha um .dll solto precisa acompanhar o habilitar/
  // desabilitar também — senão o plugin é movido e os dados dele ficam pra trás.
  if (!isServer && mod.id.toLowerCase().endsWith(".dll")) {
    const baseName = mod.id.slice(0, -4);
    const companionFrom = path.join(mod.enabled ? activeDir : disabledDir, baseName);
    const companionTo = path.join(mod.enabled ? disabledDir : activeDir, baseName);
    if (fs.existsSync(companionFrom) && fs.statSync(companionFrom).isDirectory() && !fs.existsSync(companionTo)) {
      fs.renameSync(companionFrom, companionTo);
    }
  }

  // Prepatchers do mesmo mod acompanham o habilitar/desabilitar. Sem isso, desabilitar
  // o Wedge (por exemplo) movia Wedge.Client.dll mas deixava Wedge.Prepatch.dll rodando.
  let movedPatchers = 0;
  if (!isServer) {
    const patchersActive = p(clientRoot, CLIENT_PATCHERS_DIR);
    const patchersDisabled = p(clientRoot, CLIENT_PATCHERS_DISABLED_DIR);
    const patchersFrom = mod.enabled ? patchersActive : patchersDisabled;
    const patchersTo = mod.enabled ? patchersDisabled : patchersActive;

    const registryEntry = loadRegistry(clientRoot).find((r) => r.id === mod.id);
    const manifestFiles = registryEntry?.linkedModId
      ? (loadManifest(clientRoot)[registryEntry.linkedModId] ?? [])
      : [];

    const related = findRelatedPatcherFiles(patchersFrom, mod.id, manifestFiles);
    if (related.length > 0) {
      ensureDir(patchersTo);
      for (const filePath of related) {
        const target = path.join(patchersTo, path.basename(filePath));
        if (!fs.existsSync(target)) {
          fs.renameSync(filePath, target);
          movedPatchers++;
        }
      }
    }
  }

  // As outras partes do mesmo pacote acompanham: um mod com metade servidor e metade
  // cliente meio desabilitado normalmente não funciona, e o usuário quase nunca quer isso.
  let movedSiblings = 0;
  if (!cascata) {
    // só esta parte
  } else if (mod.packageSiblings?.length) {
    // O scan já sabe quais são as outras partes, e nesses casos ele sabe melhor que
    // o registro: num pacote inferido os nomes das pastas podem diferir
    // ("MoreBotsServer" e "MoreBotsAPI"), e num pacote reunido pela identidade da
    // fonte os packageId gravados podem estar DIVERGENTES — que é exatamente a
    // situação que reinstalar meia parte criava. Procurar pelo packageId no
    // registro erraria nos dois.
    for (const sibling of mod.packageSiblings) {
      if (moveModEntry(clientRoot, serverRoot, sibling.id, sibling.type, !mod.enabled)) movedSiblings++;
    }
  } else {
    for (const sibling of findPackageSiblings(clientRoot, mod.id, mod.type)) {
      if (moveModEntry(clientRoot, serverRoot, sibling.id, sibling.type, !mod.enabled)) movedSiblings++;
    }
  }

  if (movedSiblings > 0) {
    return {
      success: true,
      message: mod.enabled
        ? `Mod disabled (${movedSiblings + 1} package parts).`
        : `Mod enabled (${movedSiblings + 1} package parts).`
    };
  }

  if (movedPatchers > 0) {
    return {
      success: true,
      message: mod.enabled
        ? `Mod disabled (along with ${movedPatchers} patcher(s)).`
        : `Mod enabled (along with ${movedPatchers} patcher(s)).`
    };
  }
  return { success: true, message: mod.enabled ? "Mod disabled." : "Mod enabled." };
}

// --- Desinstalar ---
/**
 * Remove um mod. Quando ele é parte de um pacote, as outras partes saem junto.
 *
 * A cascata existe pela mesma razão do toggleMod: meio pacote no disco não
 * funciona, e ficava pior aqui — desabilitar levava as duas metades, remover
 * levava só uma, então a linha-pai sumia da lista e a metade órfã reaparecia
 * sozinha na varredura seguinte. Era assimetria pura entre duas ações que o
 * usuário lê como equivalentes.
 *
 * `jaRemovidos` corta a recursão: cada parte, ao ser removida, olharia as
 * irmãs dela e voltaria pra esta aqui.
 */
export function uninstallMod(
  clientRoot: string,
  serverRoot: string,
  mod: ModInfo,
  jaRemovidos?: Set<string>
): { success: boolean; message: string } {
  if (mod.type === "client" && isProtectedClientEntry(mod.id)) {
    return { success: false, message: "This item is one of SPT's own files (not a mod) and can't be removed by the Manager." };
  }

  // Mods "órfãos" (manifestOnly) não têm uma pasta própria com o nome do mod —
  // são arquivos soltos rastreados individualmente no manifesto. Precisa apagar
  // cada arquivo listado, em vez de tentar achar uma pasta chamada `mod.id`.
  if (mod.manifestOnly) {
    const manifest = loadManifest(clientRoot);
    const files = manifest[mod.id];
    if (!files || files.length === 0) {
      // Registro já estava vazio/inconsistente — ainda assim limpa a entrada
      // da lista pra não deixar um fantasma que ninguém consegue remover.
      removeManifestEntry(clientRoot, mod.id);
      removeFromRegistry(clientRoot, mod.id, mod.type);
      return { success: true, message: "Entry removed from the list (no tracked files)." };
    }
    let removedCount = 0;
    for (const relPath of files) {
      if (apagarArquivoSolto(clientRoot, serverRoot, relPath)) removedCount++;
    }
    removeManifestEntry(clientRoot, mod.id);
    removeFromRegistry(clientRoot, mod.id);
    return { success: true, message: `${removedCount} orphan file(s) removed.` };
  }

  const isServer = mod.type === "server";
  const base = isServer ? serverRoot : clientRoot;
  const dir = p(base, mod.enabled ? (isServer ? SERVER_MODS_DIR : CLIENT_PLUGINS_DIR) : isServer ? SERVER_MODS_DISABLED_DIR : CLIENT_PLUGINS_DISABLED_DIR);
  const target = path.join(dir, mod.id);
  if (!fs.existsSync(target)) {
    return { success: false, message: "Mod not found: " + target };
  }

  // O mesmo mod também existe do outro lado (ativo/desativado). Confere no disco,
  // não no que a interface mandou. Remover esta cópia apaga SÓ esta pasta: o
  // registro, os patchers, os arquivos ligados e as outras partes do pacote são
  // da cópia que fica. Antes, a remoção seguia o caminho normal e levava tudo,
  // inclusive a cópia ativa (relato do Borisott: perdeu todos os mods).
  const outraCopia = resolveModPath(clientRoot, serverRoot, { id: mod.id, type: mod.type, enabled: !mod.enabled });
  if (fs.existsSync(outraCopia)) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (err) {
      return { success: false, message: mensagemDeMovimento(mod.id, err) };
    }
    return { success: true, message: "Duplicate copy removed. The other copy is still installed." };
  }

  // O GUID sai do DLL ANTES de apagar a pasta: é ele que dá nome ao prepatcher
  // do servidor (user/patchers/<GUID>), que mora fora da pasta do mod.
  const guidDoServidor = isServer ? readModMetadata(target, "server").guid : undefined;

  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (err) {
    return { success: false, message: mensagemDeMovimento(mod.id, err) };
  }

  if (isServer) {
    try {
      removerPatcherDoServidor(serverRoot, guidDoServidor);
    } catch {
      // em uso: a checagem da instalação acha a sobra depois
    }
  }

  // Prepatchers do mod saem junto na remoção — nas duas pastas, já que o mod pode estar
  // desabilitado no momento em que é removido.
  if (!isServer) {
    for (const patchersDir of [p(clientRoot, CLIENT_PATCHERS_DIR), p(clientRoot, CLIENT_PATCHERS_DISABLED_DIR)]) {
      for (const filePath of findRelatedPatcherFiles(patchersDir, mod.id)) {
        // Pode ser arquivo OU pasta: alguns mods põem os patchers numa subpasta
        // (BepInEx/patchers/Wedge/), então a remoção precisa ser recursiva.
        fs.rmSync(filePath, { recursive: true, force: true });
      }
    }
  }

  // Client mod solto (.dll) costuma ter uma pasta de dados de mesmo nome ao lado —
  // ela não é listada como mod (é dado dele), então precisa sair junto.
  if (!isServer && mod.id.toLowerCase().endsWith(".dll")) {
    const companion = path.join(dir, mod.id.slice(0, -4));
    if (fs.existsSync(companion) && fs.statSync(companion).isDirectory()) {
      fs.rmSync(companion, { recursive: true, force: true });
    }
  }

  // Remove também os arquivos soltos que vieram no mesmo arquivo desse mod. Eles
  // não aparecem como item separado na lista (ver scanMods), então precisam sair
  // junto — do contrário ficariam órfãos de verdade, sem dono e sem como remover.
  const registryAfter = loadRegistry(clientRoot);
  const registryEntry = registryAfter.find((r) => r.id === mod.id);
  let linkedFilesRemoved = 0;
  // Só remove os arquivos do pacote quando nenhum outro mod do mesmo arquivo continua
  // instalado — senão apagaria o config de um mod que ainda está lá.
  const orphanEntry =
    (registryEntry?.linkedModId ? registryAfter.find((r) => r.id === registryEntry.linkedModId) : undefined) ??
    // Vínculo implícito (ver scanMods): órfão com o mesmo nome de exibição desse mod.
    registryAfter.find((r) => r.id.startsWith("hybrid-manifest-") && r.displayName === mod.id);
  // Um "irmão" pode ser de outro tipo (o pacote instala server e client), e pode estar
  // habilitado ou desabilitado — por isso checamos as quatro combinações.
  const siblingsStillInstalled = (orphanEntry?.linkedModIds ?? []).some((id) => {
    if (id === mod.id) return false;
    return (["server", "client"] as const).some((type) =>
      [true, false].some((enabled) => fs.existsSync(resolveModPath(clientRoot, serverRoot, { id, type, enabled })))
    );
  });
  if (orphanEntry && !siblingsStillInstalled) {
    const manifest = loadManifest(clientRoot);
    for (const relPath of manifest[orphanEntry.id] ?? []) {
      if (apagarArquivoSolto(clientRoot, serverRoot, relPath)) linkedFilesRemoved++;
    }
    removeManifestEntry(clientRoot, orphanEntry.id);
    removeFromRegistry(clientRoot, orphanEntry.id);
  }

  // As outras partes do pacote. Igual ao toggleMod, o packageSiblings do scan
  // ganha do registro quando existe: num pacote inferido os nomes das pastas
  // podem diferir, e num pacote reunido pela fonte os packageId gravados podem
  // estar divergentes.
  //
  // A consulta vem ANTES de apagar o registro deste mod: o findPackageSiblings
  // acha as irmãs pelo packageId da entrada DELE, então limpar primeiro deixava
  // a busca sem âncora e devolvia lista vazia.
  const irmasDoRegistro = mod.packageSiblings?.length
    ? mod.packageSiblings
    : findPackageSiblings(clientRoot, mod.id, mod.type).map((r) => ({ id: r.id, type: r.type }));

  removeFromRegistry(clientRoot, mod.id, mod.type);
  // O casamento com a fonte é chaveado pelo nome da pasta, então some junto com
  // ela — senão o catálogo continua achando que este mod está instalado.
  forgetForgeMatch(clientRoot, mod.id);

  const vistos = jaRemovidos ?? new Set<string>();
  vistos.add(`${mod.type}:${mod.id}`);
  let partesRemovidas = 0;
  for (const irma of irmasDoRegistro) {
    const chave = `${irma.type}:${irma.id}`;
    if (vistos.has(chave)) continue;
    // A parte irmã pode estar habilitada ou desabilitada, e o ModInfo que chegou
    // aqui só descreve esta. Descobre em que pasta ela está antes de remover.
    const habilitada = [true, false].find((e) =>
      fs.existsSync(resolveModPath(clientRoot, serverRoot, { id: irma.id, type: irma.type, enabled: e }))
    );
    if (habilitada === undefined) {
      // Já não está no disco: limpa o registro pra não deixar fantasma.
      vistos.add(chave);
      removeFromRegistry(clientRoot, irma.id, irma.type);
      forgetForgeMatch(clientRoot, irma.id);
      continue;
    }
    const r = uninstallMod(
      clientRoot,
      serverRoot,
      { ...mod, id: irma.id, type: irma.type, enabled: habilitada, packageSiblings: undefined, manifestOnly: false },
      vistos
    );
    if (r.success) partesRemovidas++;
  }

  if (partesRemovidas > 0) {
    return { success: true, message: `Mod removed (${partesRemovidas + 1} package parts).` };
  }
  return {
    success: true,
    message:
      linkedFilesRemoved > 0
        ? `Mod removed (along with ${linkedFilesRemoved} file(s) that came with it).`
        : "Mod removed."
  };
}

// --- Helpers de sistema de arquivos ---

/**
 * Copia um arquivo por cima de outro, tratando o EPERM do Windows.
 *
 * Relato do mistafreez2023 (0.6.4): "EPERM: operation not permitted, copyfile"
 * num .json de config dentro de BepInEx/plugins. No Windows isso tem duas causas
 * comuns: o arquivo de destino está marcado como SOMENTE LEITURA (alguns mods
 * vêm assim, e o copyFile se recusa a sobrescrever), ou ele está ABERTO pelo jogo
 * ou pelo servidor. A primeira dá pra resolver sozinho: tira o somente leitura e
 * tenta de novo. A segunda não, então a mensagem diz o que fazer em vez de
 * mostrar o código cru do sistema.
 */
export function _copiarArquivo(src: string, dest: string): void {
  try {
    fs.copyFileSync(src, dest);
    return;
  } catch (err: any) {
    const codigo = err?.code;
    if (codigo !== "EPERM" && codigo !== "EACCES" && codigo !== "EBUSY") throw err;
    try {
      if (fs.existsSync(dest)) fs.chmodSync(dest, 0o666); // tira o somente leitura
      fs.copyFileSync(src, dest);
      return;
    } catch {
      throw new Error(
        `Couldn't overwrite "${path.basename(dest)}": the file is read-only or in use. ` +
          `Close the game and the SPT server, then try again. (${codigo})`
      );
    }
  }
}

export function copyRecursive(src: string, dest: string) {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, destPath);
    } else {
      _copiarArquivo(srcPath, destPath);
    }
  }
}

/**
 * Como copyRecursive, mas nunca escreve por cima do núcleo do client da SPT. `relPrefix`
 * é o caminho já percorrido a partir da raiz da instância, pra decidir a proteção pelo
 * caminho completo (e não só pelo nome do arquivo). Devolve o que foi pulado, pra poder
 * avisar quem instalou.
 */
function copyRecursiveProtected(src: string, dest: string, relPrefix = "", skipped: string[] = []): string[] {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (isProtectedInstancePath(rel)) {
      skipped.push(rel);
      continue;
    }
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyRecursiveProtected(srcPath, destPath, rel, skipped);
    } else {
      _copiarArquivo(srcPath, destPath);
    }
  }
  return skipped;
}

function findFilesRecursive(dir: string, extOrName: string): string[] {
  let results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(findFilesRecursive(fullPath, extOrName));
    } else if (entry.name.toLowerCase().endsWith(extOrName.toLowerCase())) {
      results.push(fullPath);
    }
  }
  return results;
}

function cleanup(tmpDir: string) {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Alguns mods vêm com uma pasta "embrulho" no topo do zip (ex: "SPT/user/mods/NomeDoMod"
 * em vez de "user/mods/NomeDoMod" direto na raiz — comum quando quem empacotou o mod
 * simplesmente zipou a pasta da própria instância). Isso procura recursivamente (até
 * alguns níveis de profundidade) por uma pasta que tenha "user" e/ou "BepInEx" como
 * filhos diretos, em vez de olhar só o nível mais raso do zip extraído.
 */
/**
 * Acha o nível do arquivo extraído a partir do qual copiar.
 *
 * A regra óbvia — desce até achar `user` ou `BepInEx` — descartava em silêncio
 * qualquer arquivo solto que estivesse ACIMA desse nível. O SVM é o caso real: o
 * .zip tem `SPT_Runtime/user/mods/...` e um `Greed.exe` na raiz, ao lado. A
 * busca descia até a SPT_Runtime, o mod instalava certo, e o executável ficava
 * fora do mundo do instalador. Ninguém via erro, porque ninguém sabia que ele
 * existia.
 *
 * Então: se há arquivo solto neste nível e existe um destino de fusão mais
 * abaixo, a fusão começa AQUI, e o flattenWrapperDirs (que já sabe desembrulhar
 * uma pasta como SPT_Runtime) resolve o resto. Sem arquivo solto, desce como
 * antes.
 */
function findMergeRoot(dir: string, depth = 0): string | null {
  if (depth > 5) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const hasUser = entries.some((e) => e.isDirectory() && e.name.toLowerCase() === "user");
  const hasBepInEx = entries.some((e) => e.isDirectory() && e.name.toLowerCase() === "bepinex");
  if (hasUser || hasBepInEx) return dir;

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findMergeRoot(path.join(dir, entry.name), depth + 1);
    if (!found) continue;
    // Achou mais abaixo. Se aqui em cima sobrou arquivo solto, ele pertence ao
    // mod e tem que vir junto — só dá pra garantir isso começando deste nível.
    return entries.some((e) => e.isFile()) ? dir : found;
  }
  return null;
}

/** Exportado só para teste: a regra acima é sutil e vale travar por escrito. */
export const _findMergeRoot = findMergeRoot;

/**
 * Confere, arquivo por arquivo, que tudo que existia em src também existe em dest
 * (mesmo tamanho). Usado pra confirmar que uma instalação realmente terminou com sucesso,
 * em vez de assumir que copyRecursive não falhou silenciosamente.
 */
function verifyCopyRecursive(
  src: string,
  dest: string,
  // Arquivos deliberadamente não copiados (núcleo da SPT que veio junto no pacote) —
  // sem isso a verificação acusaria "instalação incompleta" por algo que a gente
  // decidiu pular de propósito.
  intentionallySkipped: string[] = [],
  relPrefix = ""
): { ok: boolean; missing?: string } {
  const skippedSet = new Set(intentionallySkipped);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (skippedSet.has(rel) || isProtectedInstancePath(rel)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      const result = verifyCopyRecursive(srcPath, destPath, intentionallySkipped, rel);
      if (!result.ok) return result;
    } else {
      if (!fs.existsSync(destPath)) return { ok: false, missing: destPath };
      if (fs.statSync(srcPath).size !== fs.statSync(destPath).size) {
        return { ok: false, missing: destPath };
      }
    }
  }
  return { ok: true };
}

/* ==========================================================================
 * Integração com a API da Forge (sp-mod.com) — plataforma oficial
 * de mods do SPT. API pública, só leitura, sem chave necessária. Limite de
 * uso: 40 requisições/10s em rajada, 200/60s sustentado — por isso as
 * buscas de nome abaixo são feitas uma de cada vez com um intervalo entre
 * elas, em vez de disparar tudo de uma vez.
 * ========================================================================== */

// Fonte ativa. Mutável de propósito: quem manda é a escolha salva do usuário, e
// o main avisa aqui na inicialização e a cada troca. Deixar como constante
// obrigaria a apostar num site — e depois da queda da Forge original nenhum
// deles é aposta segura.
let activeSource: ModSource = getSourceByKey(DEFAULT_SOURCE_KEY);

export function setModSource(key: string | null | undefined): ModSource {
  activeSource = getSourceByKey(key);
  return activeSource;
}

/**
 * Um id gravado na fonte X vale na fonte ativa? Vale na mesma fonte, e entre as
 * que herdaram a numeração da Forge original (sp-mod e Forge Alt).
 */
export function idValeNaFonteAtiva(sourceKey: string | undefined): boolean {
  if (!sourceKey) return false;
  if (sourceKey === activeSource.key) return true;
  return LEGACY_ID_SOURCES.has(sourceKey) && LEGACY_ID_SOURCES.has(activeSource.key);
}

export function getModSource(): ModSource {
  return activeSource;
}

/** Responde rápido se a fonte está de pé, pra falhar com mensagem clara na troca. */
export async function pingModSource(apiBase: string): Promise<boolean> {
  return (await pingModSourceDetailed(apiBase)) === null;
}

/**
 * Igual ao pingModSource, mas diz POR QUE falhou (null = respondeu). Sem o
 * motivo, "X didn't respond" não deixava distinguir DNS, bloqueio, timeout ou
 * servidor fora do ar — e quem relata o erro não tem como descobrir sozinho.
 */
export async function pingModSourceDetailed(apiBase: string): Promise<string | null> {
  try {
    const res = await httpFetch(`${apiBase}/ping`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000)
    });
    return res.ok ? null : `HTTP ${res.status}`;
  } catch (err) {
    const nome = (err as { name?: string } | null)?.name;
    if (nome === "TimeoutError" || nome === "AbortError") return "timeout";
    return err instanceof Error ? err.message : String(err);
  }
}

export interface ForgeUpdateItem {
  name: string;
  currentVersion?: string;
  recommendedVersion?: string;
  downloadLink?: string;
  guid?: string; // identificador da Forge, gravado ao atualizar pelo app
  reason?: string;
  /** Id do mod na fonte, pra abrir a página dele direto na aba de versões. */
  modId?: number;
  /**
   * Só em atualização bloqueada: os mods instalados que travam, e o que cada um
   * aceita. Vem pronto da fonte (blocking_mods); o app só ignorava o campo.
   */
  blockingMods?: BlockingMod[];
  /** Só em incompatível: a faixa de SPT que a versão instalada declara na fonte. */
  declaredSpt?: string;
  /** Só em incompatível: serve noutro 4.1.x, só não neste (ex.: declara 4.1.5, instância 4.1.6). */
  nearMiss?: boolean;
}

export interface BlockingMod {
  /** Nome como aparece na lista (pasta), não o publicado. */
  name: string;
  modId?: number;
  /** Versão instalada do mod que trava. */
  version?: string;
  /** O que ele aceita da dependência, ex.: "~2.0.15". */
  constraint?: string;
}

export interface ForgeDuplicate {
  guid: string;
  mods: { name: string; version?: string }[];
}

export interface ForgeUpdateCheckResult {
  sptVersionUsed: string;
  updates: ForgeUpdateItem[];
  blocked: ForgeUpdateItem[];
  upToDate: ForgeUpdateItem[];
  incompatible: ForgeUpdateItem[];
  infoOnly: ForgeUpdateItem[];
  /** Pastas do mesmo tipo que apontam pro mesmo mod: ficam fora da comparação. */
  duplicates?: ForgeDuplicate[];
  unmatched: string[];
  skippedByBudget?: string[]; // não consultados: o orçamento de requisições acabou antes
}

export interface ForgeSptVersion {
  version: string;
  modCount: number;
}

// Lista de versões do SPT que a própria Forge conhece — usada pra montar um
// seletor em vez de depender de digitação livre (evita erro de digitação e
// versão inválida).
export async function getForgeSptVersions(): Promise<ForgeSptVersion[]> {
  // A API entrega no máximo 50 por página, e sem ordem as mais novas podem cair
  // na segunda: com 57 versões cadastradas, o 5.0.0 e o 4.1.7 sumiam do seletor.
  const url = `${activeSource.apiBase}/spt/versions?per_page=50&sort=-version&fields=version,mod_count,version_major,version_minor,version_patch`;
  const list: { version: string; modCount: number; partes: number[] }[] = [];
  try {
    for (let pagina = 1, ultima = 1; pagina <= ultima && pagina <= 10; pagina++) {
      const res = await forgeFetch(`${url}&page=${pagina}`);
      if (!res.ok) break;
      const json: any = await lerJson(res, activeSource.label);
      for (const v of json?.data ?? []) {
        if (list.some((x) => x.version === v.version)) continue;
        list.push({ version: v.version, modCount: v.mod_count, partes: [v.version_major ?? 0, v.version_minor ?? 0, v.version_patch ?? 0] });
      }
      ultima = Number(json?.meta?.last_page) || 1;
    }
  } catch {
    // fica com as páginas que chegaram
  }
  // Reordena aqui, pelos números: não depende de a API comparar "3.10" com "3.9" direito.
  list.sort(({ partes: a }, { partes: b }) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  return list.map(({ version, modCount }) => ({ version, modCount }));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A gente só guarda o NOME do mod localmente, não um ID/GUID da Forge — então
// achar o mod certo lá é por busca de nome (heurística). Funciona bem pra
// nomes específicos, pode errar em casos raros de nome genérico/duplicado.
// Já traz a versão mais recente conhecida junto (via include=versions), numa
// chamada só — útil pra mods sem versão local legível (ex: mods puramente
// .dll sem package.json, tipo o SVM), onde não dá pra comparar mas ainda dá
// pra mostrar "essa é a versão mais recente que a Forge conhece".
/* --------------------------------------------------------------------------
 * Casamento de mod instalado -> mod da Forge.
 *
 * O nome da pasta quase nunca é igual ao nome publicado na Forge:
 *   "DrakiaXYZ-BigBrain"                -> "BigBrain"
 *   "unbreakableKeys"                   -> "Unbreakable keys"
 *   "acidphantasm-bosseshavelegamedals" -> "Bosses Have Lega Medals"
 * Por isso a busca só por nome exato (como era antes) falhava na maioria dos
 * mods, e quase tudo caía em "não encontrado".
 *
 * Agora tentamos várias estratégias, da mais confiável pra menos:
 *   1. slug exato          (derivado do nome da pasta, inclusive quebrando camelCase)
 *   2. nome exato
 *   3. slug/nome sem o prefixo de autor ("DrakiaXYZ-" etc.)
 *   4. busca full-text     (último recurso)
 *
 * As estratégias 3 e 4 podem gerar candidato genérico demais ("Amands-Graphics"
 * vira "graphics"), então elas SÓ são aceitas se passarem numa verificação de
 * plausibilidade. Casar errado é pior que não casar: além de mostrar
 * "atualização disponível" mentirosa, o restaurador de modlist usa esse mesmo
 * casamento pra baixar mod automaticamente — casar errado instalaria o mod errado.
 * ------------------------------------------------------------------------ */

function slugifyName(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2") // camelCase -> camel-Case
    .replace(/[_\s]+/g, "-")
    .replace(/[^a-zA-Z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

// Reduz a uma forma comparável: só letras e números, minúsculo. Usado pra
// verificar se um resultado da Forge realmente corresponde ao que pedimos.
function normalizeForCompare(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function splitAuthorPrefix(name: string): { author?: string; rest: string } {
  // O ponto é tão comum quanto o hífen como separador de autor: numa instalação real,
  // 16 mods não casavam só por isso (Tyfon.UIFixes, IcyClawz.ItemAttributeFix,
  // Kat.BetterAmmoLoadingList, Tosox.DynamicItemWeights, ...).
  const match = /^([A-Za-z0-9]+)[-_.](.+)$/.exec(name);
  // O resto precisa ter letra: senão "SAIN.4.4.3" viraria autor "SAIN" + nome "4.4.3",
  // e o sufixo de versão seria tratado como se fosse o nome do mod.
  if (match && match[2].length >= 3 && /[a-zA-Z]/.test(match[2])) {
    return { author: match[1], rest: match[2] };
  }
  return { rest: name };
}

/**
 * Pasta nomeada com o GUID do mod ("com.swiftxp.spt.showmethemoney"). O último segmento
 * costuma ser o nome, e o segundo, o autor — que serve de verificação.
 */
function splitGuidLikeFolder(name: string): { author?: string; rest?: string } {
  const parts = name.split(".");
  if (parts.length < 3) return {};
  if (!/^(com|org|net|me|xyz|io|dev)$/i.test(parts[0])) return {};
  return { author: parts[1], rest: parts[parts.length - 1] };
}

interface MatchCandidates {
  strictSlugs: string[]; // derivados do nome COMPLETO da pasta — alta confiança
  strictNames: string[];
  looseSlugs: string[]; // sem o prefixo de autor — precisam de verificação
  looseNames: string[];
  authorHint?: string;
}

/**
 * Tira do nome da pasta o que não faz parte do nome do mod na Forge. Padrões vistos numa
 * instalação real de 136 mods, todos falhando o casamento antes disso:
 *
 *   "WTT-PackNStrap-2.0.4"  -> "WTT-PackNStrap"    (versão anexada na pasta)
 *   "SAIN.4.4.3"            -> "SAIN"
 *   "MedicalAttention-Client" -> "MedicalAttention" (metade cliente de um pacote)
 *   "MergeConsumablesServer"  -> "MergeConsumables"
 *   "[SVM] Server Value Modifier" -> "Server Value Modifier"
 */
function stripFolderNameNoise(name: string): string[] {
  const variants = new Set<string>([name]);
  let current = name;

  // "[SVM] Nome" -> "Nome"
  const withoutTag = current.replace(/^\[[^\]]+\]\s*/, "").trim();
  if (withoutTag && withoutTag !== current) {
    variants.add(withoutTag);
    current = withoutTag;
  }

  // sufixo de versão: "-2.0.4", ".4.4.3", "_1.2"
  const withoutVersion = current.replace(/[-._]v?\d+(\.\d+){1,3}$/i, "").trim();
  if (withoutVersion && withoutVersion !== current) {
    variants.add(withoutVersion);
    current = withoutVersion;
  }

  // sufixo de parte do pacote: "-Client", "Server", ".Net"
  const withoutPart = current.replace(/[-._]?(client|server|\.net)$/i, "").trim();
  if (withoutPart && withoutPart.length >= 3 && withoutPart !== current) {
    variants.add(withoutPart);
  }

  return [...variants].filter(Boolean);
}

function buildMatchCandidates(folderName: string): MatchCandidates {
  const { cleanName } = stripLoadOrderPrefix(folderName); // ignora "01_" de pastas legadas
  const { author, rest } = splitAuthorPrefix(cleanName);
  const spaced = (v: string) =>
    v
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2") // camelCase -> camel Case
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2") // "UIFixes" -> "UI Fixes"
      .replace(/[-_.]+/g, " ")
      .trim();

  const guidLike = splitGuidLikeFolder(cleanName);
  const cleanVariants = [...new Set([...stripFolderNameNoise(cleanName), ...(guidLike.rest ? [guidLike.rest] : [])])];
  const strictSlugs = [...new Set(cleanVariants.map(slugifyName))].filter(Boolean);
  // No máximo 2 tentativas de nome por mod: a mais limpa primeiro (mais chance de bater
  // com o nome publicado) e a crua como reserva. Mais que isso multiplica requisições
  // sem ganho proporcional, e o orçamento é curto.
  const orderedVariants = [...cleanVariants].sort((a, b) => a.length - b.length);
  const strictNames = [...new Set(orderedVariants.flatMap((v) => [v, spaced(v)]))]
    // Variante sem letra nenhuma ("4 4 3") nunca vai casar com nome de mod — só gastaria
    // uma requisição do orçamento.
    .filter((v) => v && /[a-zA-Z]/.test(v))
    .slice(0, 3);
  const looseSlugs =
    rest !== cleanName ? [...new Set([slugifyName(rest)])].filter(Boolean) : [];
  // Ordena pela forma com espaços primeiro: o nome publicado quase sempre tem espaços
  // ("UI Fixes", "Dynamic Item Weights"), não camelCase.
  // O nome sem o autor também precisa passar pela limpeza: "Tyfon.UIFixes.Server"
  // deixa "UIFixes.Server", e o que interessa é "UI Fixes".
  const looseRaw = guidLike.rest ?? (rest !== cleanName ? rest : undefined);
  const looseBase = looseRaw ? (stripFolderNameNoise(looseRaw).sort((a, b) => a.length - b.length)[0] ?? looseRaw) : undefined;
  const looseNames = looseBase
    ? [...new Set([spaced(looseBase), looseBase])].filter((v) => v && /[a-zA-Z]/.test(v))
    : [];

  // Na pasta-GUID ("com.swiftxp.spt.showmethemoney"), o split simples pegaria "com"
  // como autor — o autor de verdade é o segundo segmento.
  return { strictSlugs, strictNames, looseSlugs, looseNames, authorHint: guidLike.author ?? author };
}

/**
 * Um casamento "solto" (sem prefixo de autor, ou via busca full-text) só vale se
 * der pra confirmar de outro jeito: ou o autor na Forge bate com o prefixo que a
 * gente tirou do nome da pasta, ou o nome publicado contém o que procuramos.
 */
function isPlausibleMatch(candidate: any, searched: string, authorHint?: string): boolean {
  const rawName = String(candidate?.name ?? "");
  // O nome PUBLICADO também pode ter prefixo em colchetes ("[SAIN] Twitch Players"),
  // então a comparação precisa considerar as duas formas dos dois lados.
  const rawNameNoTag = rawName.replace(/^\[[^\]]+\]\s*/, "").trim();
  const rawSlug = String(candidate?.slug ?? "");
  const forgeName = normalizeForCompare(rawName);
  const forgeSlug = normalizeForCompare(rawSlug);
  const forgeOwner = normalizeForCompare(String(candidate?.owner?.name ?? ""));
  const target = normalizeForCompare(searched);
  if (!target) return false;

  // 1) Igualdade — o caso ideal.
  if (forgeSlug === target || forgeName === target) return true;

  // 2) Autor confere — forte o bastante mesmo com nome diferente.
  if (authorHint && forgeOwner && forgeOwner === normalizeForCompare(authorHint)) return true;

  // 3) Nome publicado começa com o que procuramos, terminando em limite de palavra.
  //    Cobre o caso MUITO comum de a Forge usar título longo enquanto a pasta usa o
  //    nome curto: "SAIN" -> "SAIN - Solarint's AI Modifications - ...".
  //    O limite de palavra evita casar "keys" com "KeysReworked": exigimos que o que
  //    vem logo depois no nome ORIGINAL não seja letra/número.
  if (normalizeForCompare(rawNameNoTag) === target) return true;
  if (target.length >= 3 && startsWithAtWordBoundary(rawName, searched)) return true;
  if (target.length >= 3 && rawNameNoTag !== rawName && startsWithAtWordBoundary(rawNameNoTag, searched)) return true;
  if (target.length >= 3 && startsWithAtWordBoundary(rawSlug, searched)) return true;

  return false;
}

/**
 * "SAIN - Solarint's..." começa com "SAIN" seguido de espaço -> true.
 * "KeysReworked" começa com "Keys" seguido de "R" (letra) -> false.
 * A comparação ignora maiúsculas e pontuação no trecho comparado, mas exige que o
 * caractere logo após o trecho seja um separador de verdade.
 */
function startsWithAtWordBoundary(fullValue: string, prefix: string): boolean {
  const normalizedPrefix = normalizeForCompare(prefix);
  if (!normalizedPrefix) return false;
  let consumed = 0;
  let matchedChars = 0;
  for (const char of fullValue) {
    const isAlphaNum = /[a-zA-Z0-9]/.test(char);
    if (isAlphaNum) {
      if (matchedChars >= normalizedPrefix.length) return false; // ainda em palavra -> não é limite
      if (char.toLowerCase() !== normalizedPrefix[matchedChars]) return false;
      matchedChars++;
    } else if (matchedChars >= normalizedPrefix.length) {
      return true; // consumiu o prefixo inteiro e chegou num separador
    }
    consumed++;
    if (matchedChars === normalizedPrefix.length && consumed === fullValue.length) return true;
  }
  return matchedChars === normalizedPrefix.length;
}

interface ForgeMatch {
  identifier: string;
  modId: number; // id numérico da Forge — sempre existe, mesmo quando guid é null
  latestVersion?: string;
  latestVersionLink?: string;
  /** Todas as versões publicadas. Restaurar uma lista precisa de uma versão
   *  ESPECÍFICA, não da mais nova, então a lista inteira tem que chegar lá. */
  versions?: { version?: string; link?: string }[];
  forgeName?: string;
  /** Autor publicado. A resposta já trazia (owner.name) e era descartada, então
   *  mod restaurado por lista aparecia sem autor na interface. */
  forgeAuthor?: string;
  confidence: "exact" | "derived";
}

/**
 * Qual versão baixar ao restaurar uma lista importada.
 *
 * A versão que a lista registrou GANHA da mais recente. Restaurar é reproduzir
 * uma instalação que funcionava, não atualizar tudo: quem exportou com o SAIN
 * 4.4.3 e recebe o 4.5.0 pode ter a combinação inteira quebrada. Isso era um
 * bug relatado — a versão estava gravada no arquivo exportado e simplesmente
 * não era lida de volta na hora de restaurar.
 *
 * Se a versão pedida não existe mais na fonte, cai na mais recente em vez de
 * não instalar nada: meia restauração é melhor que nenhuma, e a versão que
 * entrou aparece na fila pro usuário conferir.
 */
export function escolheVersaoParaRestaurar(
  info: { versions?: { version?: string; link?: string }[]; latestVersion?: string; latestVersionLink?: string },
  versaoPedida?: string
): { version?: string; link: string } | null {
  if (versaoPedida) {
    const exata = info.versions?.find((v) => v.version === versaoPedida && v.link);
    if (exata?.link) return { version: exata.version, link: exata.link };
  }
  if (info.latestVersionLink) return { version: info.latestVersion, link: info.latestVersionLink };
  // Sem link da mais recente, aceita qualquer uma que tenha link.
  const qualquer = info.versions?.find((v) => v.link);
  return qualquer?.link ? { version: qualquer.version, link: qualquer.link } : null;
}

function toForgeMatch(entry: any, confidence: "exact" | "derived"): ForgeMatch {
  const versions = Array.isArray(entry.versions) ? entry.versions : [];
  const latest = versions[0];
  return {
    identifier: typeof entry.guid === "string" ? entry.guid : String(entry.id),
    modId: Number(entry.id),
    latestVersion: latest?.version,
    latestVersionLink: latest?.link,
    versions: versions.map((v: any) => ({ version: v?.version, link: v?.link })),
    forgeName: typeof entry.name === "string" ? entry.name : undefined,
    forgeAuthor: typeof entry.owner?.name === "string" ? entry.owner.name : undefined,
    confidence
  };
}

/* Limites da API: 40 req/10s (burst, bloqueia 30s) e 200 req/60s (sustentado,
 * bloqueia 60s). Estourar sai MUITO caro — meio minuto ou um minuto inteiro sem
 * conseguir falar com a fonte —, então vale sobrar folga em vez de espremer.
 *
 * 400ms = 25 req/10s (62% do burst) e 150 req/60s (75% do sustentado). Os 320ms
 * de antes davam 187/60s: só 6% abaixo do teto, sem margem pra nada.
 *
 * O intervalo vale pra TODA chamada à API, e não só pra checagem de atualizações
 * — era esse o furo. Busca de mods, categorias, versões do SPT e /mods/updates
 * disparavam direto, sem passar por aqui. Quem abria o browse e depois checava
 * atualizações estourava o burst e levava 30s de bloqueio; os três primeiros 429
 * abortavam a checagem, e o resultado era "N mods não verificados" logo de cara. */
const FORGE_MIN_REQUEST_INTERVAL_MS = 400;
let lastForgeRequestAt = 0;

async function forgeRateLimitGate(): Promise<void> {
  const since = Date.now() - lastForgeRequestAt;
  if (since < FORGE_MIN_REQUEST_INTERVAL_MS) {
    await delay(FORGE_MIN_REQUEST_INTERVAL_MS - since);
  }
  lastForgeRequestAt = Date.now();
}

/**
 * fetch pra API da fonte, respeitando o intervalo acima. Use SEMPRE isto em vez de
 * fetch direto — o orçamento de requisições só protege quem passa por aqui.
 *
 * Exceções legítimas: /ping (isento de limite), download de arquivo de mod (não é
 * a API) e a API do GitHub (outro servidor, outro limite).
 */
/** Contadores de diagnóstico da checagem. Zerados no início de cada matchForgeMods. */
const forgeStats = {
  requisicoes: 0,
  msEsperando: 0,
  msNaRede: 0,
  ms429: 0,
  n429: 0,
  respostasVazias: 0,
  porEndpoint: new Map<string, { n: number; ms: number }>()
};

function resetForgeStats() {
  forgeStats.requisicoes = 0;
  forgeStats.msEsperando = 0;
  forgeStats.msNaRede = 0;
  forgeStats.ms429 = 0;
  forgeStats.n429 = 0;
  forgeStats.respostasVazias = 0;
  forgeStats.porEndpoint.clear();
}

function rotuloEndpoint(url: string): string {
  try {
    const u = new URL(url);
    const filtros = [...u.searchParams.keys()].filter((k) => k.startsWith("filter[")).sort().join(",");
    return u.pathname.replace(/\/\d+/g, "/{id}") + (filtros ? ` ?${filtros}` : "");
  } catch {
    return url.slice(0, 60);
  }
}

/**
 * Lê a resposta como JSON, mas com erro que diz alguma coisa quando não é JSON.
 *
 * Relato real: "Não foi possível consultar o Forge: Unexpected token '<'". Isso é
 * HTML chegando no lugar de JSON — página de erro do Cloudflare, manutenção, 502,
 * ou o portal cativo de um Wi-Fi de hotel interceptando a requisição. A mensagem
 * de parse não ajuda nem o usuário nem quem vai investigar; o status HTTP e o
 * começo do corpo ajudam os dois.
 */
async function lerJson(res: Response, ondeVeio: string): Promise<any> {
  const texto = await res.text();
  let json: any;
  try {
    json = JSON.parse(texto);
  } catch {
    const tipo = res.headers.get("content-type") || "no content-type";
    const inicio = texto.trim().slice(0, 120).replace(/\s+/g, " ");
    throw new Error(
      `${ondeVeio} responded ${res.status} ${res.statusText} instead of JSON ` +
        `(${tipo}). Start of response: ${inicio || "(empty)"}`
    );
  }
  aplicarBuilds(json, versaoSptParaBuilds());
  return json;
}

/* --------------------------------------------------------------------------
 * Builds por versão do SPT (sp-mod.com, dezembro de 2026).
 *
 * Uma versão de mod pode ter vários "builds", um arquivo por faixa de SPT
 * (ex.: Volcano's Subtitle 2.4.2: ~4.1, ~4.0.13 e ~3.11). A API continua
 * mandando o `link` e a `spt_version_constraint` da versão, mas o link é o do
 * PRIMEIRO build e a faixa é a junção de todos ("~4.1 || ~4.0.13 || ~3.11"):
 * quem estava no 4.0 instalava o arquivo do 4.1, e o app ainda dizia que era
 * compatível.
 *
 * Aqui, logo depois de ler o JSON da fonte, toda versão com `builds` passa a
 * ter o link, a faixa e o tamanho do build que serve pra versão do SPT da
 * instância. O resto do app (busca, versões, dependências, perfis, addons...)
 * continua lendo `link` como antes e já recebe o arquivo certo. Sem build que
 * sirva, a versão fica como veio, e a faixa juntada já faz ela aparecer como
 * incompatível. O /mods/updates já devolve o build certo sozinho.
 * ------------------------------------------------------------------------ */
let fornecedorVersaoSpt: (() => string | undefined) | null = null;

/** O main informa de onde vem a versão do SPT da instância (override ou detectada). */
export function configurarVersaoSptParaBuilds(fn: (() => string | undefined) | null) {
  fornecedorVersaoSpt = fn;
}

function versaoSptParaBuilds(): string | undefined {
  try {
    return fornecedorVersaoSpt?.() || undefined;
  } catch {
    return undefined;
  }
}

/** O build que serve pra esta versão do SPT, ou undefined. Exportado pra teste. */
export function escolherBuild(builds: unknown, versaoSpt: string | undefined): any | undefined {
  if (!versaoSpt || !Array.isArray(builds)) return undefined;
  return builds.find(
    (b: any) => typeof b?.link === "string" && b.link && typeof b?.spt_version_constraint === "string" && satisfaz(b.spt_version_constraint, versaoSpt) === true
  );
}

/** Reescreve, no lugar, toda versão com `builds` pro build da versão do SPT. Exportado pra teste. */
export function aplicarBuilds(no: unknown, versaoSpt: string | undefined, profundidade = 0): void {
  if (!versaoSpt || profundidade > 8 || no === null || typeof no !== "object") return;
  if (Array.isArray(no)) {
    for (const item of no) aplicarBuilds(item, versaoSpt, profundidade + 1);
    return;
  }
  const obj = no as Record<string, any>;
  if (Array.isArray(obj.builds) && obj.builds.length > 1 && typeof obj.link === "string") {
    const b = escolherBuild(obj.builds, versaoSpt);
    if (b) {
      obj.link = b.link;
      obj.spt_version_constraint = b.spt_version_constraint;
      if (b.content_length !== undefined) obj.content_length = b.content_length;
    }
  }
  for (const valor of Object.values(obj)) {
    if (valor !== null && typeof valor === "object") aplicarBuilds(valor, versaoSpt, profundidade + 1);
  }
}

async function forgeFetch(url: string, init?: RequestInit): Promise<Response> {
  const t0 = Date.now();
  await forgeRateLimitGate();
  const t1 = Date.now();
  forgeStats.requisicoes++;
  forgeStats.msEsperando += t1 - t0;
  const rotulo = rotuloEndpoint(url);
  const acc = forgeStats.porEndpoint.get(rotulo) ?? { n: 0, ms: 0 };
  try {
    return await httpFetch(url, {
      ...init,
      headers: { Accept: "application/json", "User-Agent": "SPT-Mod-Manager", ...(init?.headers ?? {}) }
    });
  } finally {
    const gasto = Date.now() - t1;
    forgeStats.msNaRede += gasto;
    acc.n++;
    acc.ms += gasto;
    forgeStats.porEndpoint.set(rotulo, acc);
  }
}

// Estado por execução de checagem: teto de requisições e contagem de 429, pra garantir
// que a operação SEMPRE termina em tempo previsível em vez de ficar tentando pra sempre.
interface ForgeBudget {
  remaining: number;
  rateLimitHits: number;
  aborted: boolean;
}

function newForgeBudget(modCount: number): ForgeBudget {
  // ~4 tentativas por mod (uma por estratégia), com piso e teto. O teto antigo de 160
  // truncava em silêncio quem tem instalação grande: com 118 mods, a busca parava na
  // metade e o resto era reportado como "não encontrado" sem nunca ter sido consultado.
  // Até 5 requisições por mod (3 nomes + nome sem autor + busca textual). A folga
  // importa: com o orçamento exatamente no limite, um mod que usa todas as tentativas
  // empurra outro pra fora, e o que fica de fora aparece como "não encontrado" sem
  // nunca ter sido consultado.
  return { remaining: Math.min(Math.max(modCount * 7, 30), 1400), rateLimitHits: 0, aborted: false };
}

/**
 * Fatia uma lista de valores de modo que o parâmetro montado com eles nunca fique
 * grande demais pra URL.
 *
 * Cortar por QUANTIDADE não serve: 120 mods de GUID curto caberiam numa
 * requisição só, e 60 de GUID longo já estouram. Foi exatamente isso que deu
 * `414 URI Too Long` na checagem de atualizações de quem tem instalação grande
 * (relato do FlachkopfLarry): a lista inteira ia numa única URL.
 *
 * O corte é pelo tamanho JÁ CODIFICADO, que é o que o servidor recebe — a vírgula
 * separadora custa 3 caracteres (`%2C`) depois de codificada, não 1.
 */
export function fatiarPorTamanho(valores: string[], limite = 1500, maxItens = 100): string[][] {
  const fatias: string[][] = [];
  let atual: string[] = [];
  let tamanho = 0;
  for (const valor of valores) {
    const bruto = encodeURIComponent(valor).length;
    const custo = atual.length === 0 ? bruto : bruto + 3;
    // Valor sozinho maior que o limite vai numa fatia própria: melhor uma
    // requisição que pode falhar do que descartar o mod em silêncio.
    if (atual.length > 0 && (tamanho + custo > limite || atual.length >= maxItens)) {
      fatias.push(atual);
      atual = [];
      tamanho = 0;
    }
    tamanho += atual.length === 0 ? bruto : bruto + 3;
    atual.push(valor);
  }
  if (atual.length > 0) fatias.push(atual);
  return fatias;
}

/**
 * Requisição à Forge respeitando rate limit, orçamento e 429 (com Retry-After).
 * Devolve null em qualquer falha — o chamador segue sem quebrar a checagem inteira.
 */
async function forgeFetchJson(url: string, budget: ForgeBudget, retriedAfter429 = false): Promise<any | null> {
  if (budget.aborted || budget.remaining <= 0) return null;
  budget.remaining--;
  await forgeRateLimitGate();
  try {
    const res = await forgeFetch(url);
    if (res.status === 429) {
      budget.rateLimitHits++;
      // Se continuar batendo no limite, desistir é melhor que insistir: a doc trata
      // burlar o limite como hostilidade, e o usuário prefere um resultado parcial
      // rápido a uma tela "Consultando..." parada por minutos.
      if (budget.rateLimitHits >= 3 || retriedAfter429) {
        budget.aborted = true;
        return null;
      }
      // O bloqueio dura 30s (burst) ou 60s (sustentado), então o teto tem que
      // caber nos dois: 35s deixava a retentativa cair ainda dentro do bloqueio
      // de 60s, gastando a tentativa à toa.
      const retryAfter = Number(res.headers.get("retry-after") || 0);
      await delay(Math.min(Math.max(retryAfter, 1), 65) * 1000);
      return forgeFetchJson(url, budget, true);
    }
    if (!res.ok) return null;
    return await lerJson(res, activeSource.label);
  } catch {
    return null;
  }
}

/**
 * ATENÇÃO: na API da Forge, filter[name] e filter[slug] são filtros FUZZY de valor
 * único — não aceitam lista separada por vírgula (só filter[guid], filter[id] e
 * filter[hub_id] aceitam). Por isso aqui é uma requisição por valor, e o resultado
 * ainda passa por verificação, já que "fuzzy" pode trazer coisa parecida mas errada.
 *
 * NÃO usar filter[include_legacy] junto com outro filtro: medido contra o sp-mod,
 * quando ele está presente o filter[id] é IGNORADO e a API devolve o catálogo
 * inteiro paginado (1433 mods) em vez do que foi pedido. Como nenhum dos mods
 * devolvidos batia com o solicitado, TODA consulta em lote voltava sem casamento
 * e cada mod caía nas estratégias lentas — 3 a 5 segundos por mod, e no fim a
 * checagem estourava o limite de requisições e abortava.
 *
 * Ele também não fazia falta: com e sem o parâmetro, a mesma busca por categoria
 * devolve a mesma quantidade.
 */
async function fetchForgeByFuzzyFilter(filterKey: "slug" | "name", value: string, budget: ForgeBudget): Promise<any[]> {
  const url = new URL(`${activeSource.apiBase}/mods`);
  url.searchParams.set(`filter[${filterKey}]`, value);
  url.searchParams.set("per_page", "10");
  url.searchParams.set("include", "versions");
  // Sem restringir "fields": a restauração de modlist precisa do LINK de download de
  // cada versão, e a resposta reduzida não garante trazer esse campo. Pedir o objeto
  // completo custa alguns KB a mais e evita "não baixa nada" silencioso.
  const json = await forgeFetchJson(url.toString(), budget);
  return Array.isArray(json?.data) ? json.data : [];
}

// GUID SIM aceita lote de verdade — é o único caminho realmente confiável e barato.
// Uma requisição resolve dezenas de mods, sem fuzzy e sem ambiguidade.
async function fetchForgeByIds(ids: string[], budget: ForgeBudget): Promise<any[]> {
  if (ids.length === 0) return [];
  const results: any[] = [];
  // Fatia por tamanho de URL, não por contagem — mesmo motivo do 414 na checagem
  // de atualizações: 25 identificadores curtos e 25 longos não dão a mesma URL.
  for (const fatia of fatiarPorTamanho(ids, 1500, 25)) {
    const url = new URL(`${activeSource.apiBase}/mods`);
    url.searchParams.set("filter[id]", fatia.join(","));
    url.searchParams.set("per_page", "50");
    url.searchParams.set("include", "versions");
      const json = await forgeFetchJson(url.toString(), budget);
    const n = Array.isArray(json?.data) ? json.data.length : 0;
    // Lote que volta vazio é o sintoma de a fonte não aceitar vários valores
    // separados por vírgula. Registrar separadamente evita confundir "a fonte não
    // tem esses mods" com "a fonte não entendeu a consulta".
    if (n === 0) forgeStats.respostasVazias++;
    if (n) results.push(...json.data);
  }
  return results;
}

async function fetchForgeByGuids(guids: string[], budget: ForgeBudget): Promise<any[]> {
  if (guids.length === 0) return [];
  const results: any[] = [];
  // GUID é texto livre e há mod com GUID bem longo: corta por tamanho da URL.
  for (const fatia of fatiarPorTamanho(guids, 1500, 25)) {
    const url = new URL(`${activeSource.apiBase}/mods`);
    url.searchParams.set("filter[guid]", fatia.join(","));
    url.searchParams.set("per_page", "50");
    url.searchParams.set("include", "versions");
      const json = await forgeFetchJson(url.toString(), budget);
    const n = Array.isArray(json?.data) ? json.data.length : 0;
    // Lote que volta vazio é o sintoma de a fonte não aceitar vários valores
    // separados por vírgula. Registrar separadamente evita confundir "a fonte não
    // tem esses mods" com "a fonte não entendeu a consulta".
    if (n === 0) forgeStats.respostasVazias++;
    if (n) results.push(...json.data);
  }
  return results;
}

/**
 * Resolve vários mods de uma vez. Retorna um mapa nome-da-pasta -> casamento.
 * Faz o grosso em poucas requisições em lote e só cai pra busca individual
 * (full-text) no que sobrar.
 */
/**
 * Cache de casamento: nome-da-pasta -> GUID resolvido na Forge.
 *
 * Achar um mod que NÃO declara GUID custa até 4 consultas (slug, nome, sem prefixo,
 * busca textual), e o ritmo é limitado pela API — ~1,2s por mod. Guardando o GUID
 * descoberto, a checagem seguinte resolve esse mod junto com os outros na consulta em
 * lote por GUID, que é uma requisição pra cada 25 mods. Na prática: a primeira checagem
 * é lenta, as próximas são quase instantâneas.
 */

/**
 * O cache guarda o ID NUMÉRICO da fonte, POR FONTE.
 *
 * Por que id e não guid: o id existe sempre, por construção. O guid depende de o
 * autor ter registrado um na plataforma, e conteúdo sem DLL (preset, pack de
 * config) nunca tem. Medido contra 73 mods reais que precisaram de casamento por
 * nome, todos tinham guid preenchido — então guid também funcionaria aqui, mas o
 * id dispensa o "quase sempre".
 *
 * Por que POR FONTE: sp-mod e Forge Alt herdaram os mesmos ids da Forge original,
 * o que é herança e não garantia. Uma fonte futura pode numerar do próprio jeito,
 * e aí um id 791 que era o SAIN vira outro mod — casando calado com o errado.
 *
 * Formato:
 *   { "SAIN": { "ids": { "sp-mod": "791" } } }
 *
 * O formato antigo era { "SAIN": "791" }, sem fonte. Ele é migrado como sendo da
 * Forge original e reaproveitado nas fontes que herdaram a numeração dela —
 * descartar jogaria fora justamente os mods que custaram ~1,2s cada pra resolver.
 */
interface MatchCacheEntry {
  ids: Record<string, string>;
  /**
   * Quando a busca completa por este mod terminou sem achar nada, por fonte (ISO).
   *
   * Sem isto, um mod que não existe no catálogo esgota TODA a cadeia de estratégias
   * (nome, nome sem prefixo, busca textual) em toda checagem — 7 a 12 requisições,
   * 3 a 5 segundos, pra chegar sempre na mesma resposta. Numa instalação com umas
   * quatro dezenas desses, são minutos gastos por checagem, toda vez.
   *
   * Não é permanente: mod não publicado hoje pode ser publicado amanhã, então a
   * anotação vence (ver MATCH_MISS_TTL_DAYS) e a busca completa acontece de novo.
   */
  misses?: Record<string, string>;
  /**
   * Fontes em que o id foi ESCOLHIDO pela pessoa ("Vincular à página do mod"),
   * não descoberto pela busca. A checagem nunca sobrescreve um id manual: se a
   * pessoa teve que vincular na mão, é porque a busca por nome erra esse mod.
   */
  manual?: Record<string, true>;
  /**
   * Versão instalada informada pela pessoa, pra mod que não declara versão
   * (sem package.json, DLL sem número) ou declara errado. Sem ela a checagem só
   * consegue dizer "a mais nova é X", nunca "há atualização".
   */
  version?: string;
}

/** Quanto tempo confiar num "não achei" antes de procurar de novo. */
const MATCH_MISS_TTL_DAYS = 7;

function missAindaVale(entry: MatchCacheEntry | undefined, sourceKey: string): boolean {
  const quando = entry?.misses?.[sourceKey];
  if (!quando) return false;
  const idade = Date.now() - new Date(quando).getTime();
  if (!Number.isFinite(idade) || idade < 0) return false; // data corrompida: procura
  return idade < MATCH_MISS_TTL_DAYS * 24 * 60 * 60 * 1000;
}

/** Fontes que herdaram a numeração da Forge original — o cache antigo vale nelas. */
// "forge-alt" fica mesmo fora da lista de fontes: mod instalado por ela até a
// 0.8.x tem esse id gravado, e ele vale no sp-mod.
const LEGACY_ID_SOURCES = new Set(["sp-mod", "forge-alt"]);
const LEGACY_SOURCE_KEY = "legacy-forge";

export function loadForgeMatchCache(root: string): Record<string, MatchCacheEntry> {
  try {
    const file = metaPath(root, "forge-match");
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (typeof parsed !== "object" || !parsed) return {};

    const out: Record<string, MatchCacheEntry> = {};
    for (const [folderName, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        // Formato antigo: id solto, sem fonte.
        out[folderName] = { ids: { [LEGACY_SOURCE_KEY]: value } };
      } else if (value && typeof value === "object" && typeof (value as any).ids === "object") {
        out[folderName] = { ids: { ...(value as any).ids } };
        const misses = (value as any).misses;
        if (misses && typeof misses === "object") out[folderName].misses = { ...misses };
        const manual = (value as any).manual;
        if (manual && typeof manual === "object") {
          const limpo: Record<string, true> = {};
          for (const [k, v] of Object.entries(manual)) if (v === true) limpo[k] = true;
          if (Object.keys(limpo).length) out[folderName].manual = limpo;
        }
        const versao = (value as any).version;
        if (typeof versao === "string" && versao.trim()) out[folderName].version = versao.trim().slice(0, 64);
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Id utilizável nesta fonte: o dela, ou o legado quando a fonte herdou a numeração. */
export function cachedIdFor(entry: MatchCacheEntry | undefined, sourceKey: string): string | undefined {
  if (!entry) return undefined;
  const direto = entry.ids[sourceKey];
  if (direto) return direto;
  return LEGACY_ID_SOURCES.has(sourceKey) ? entry.ids[LEGACY_SOURCE_KEY] : undefined;
}

/** Id numérico da fonte ativa gravado pela checagem de atualização, se houver. */
function idDoCasamento(cache: Record<string, MatchCacheEntry>, pasta: string): number | undefined {
  const id = Number(cachedIdFor(cache[pasta], activeSource.key));
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

/* ==========================================================================
 * Categorias
 *
 * Duas coisas diferentes moram no mesmo arquivo da instância:
 * - "fonte": a categoria que o catálogo dá a cada mod (Traders, Quests...),
 *   guardada por id numérico e por fonte, porque muda quase nunca e baixar
 *   de novo a cada abertura seria requisição jogada fora;
 * - "custom": as categorias que o usuário criou e em qual delas pôs cada mod.
 *   Isso é dado DELE, então fica na instância (vai junto se ele copiar a pasta
 *   e, na 0.8.0, entra nos perfis).
 * ========================================================================== */


export interface CategoriasCustom {
  categories: { id: string; name: string }[];
  /** chave da linha na árvore (packageId ou solo:tipo:id) -> id da categoria */
  assign: Record<string, string>;
}

interface ArquivoCategorias {
  fonte: Record<string, Record<string, string>>; // fonte -> id do mod -> título
  custom: CategoriasCustom;
}

function lerArquivoCategorias(root: string): ArquivoCategorias {
  const vazio: ArquivoCategorias = { fonte: {}, custom: { categories: [], assign: {} } };
  try {
    const file = metaPath(root, "categories");
    if (!fs.existsSync(file)) return vazio;
    const bruto = JSON.parse(fs.readFileSync(file, "utf-8"));
    return { fonte: validaFonte(bruto?.fonte), custom: validaCustom(bruto?.custom) };
  } catch {
    return vazio;
  }
}

function gravarArquivoCategorias(root: string, dados: ArquivoCategorias): void {
  gravarMeta(root, "categories", dados);
}

function validaFonte(bruto: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!bruto || typeof bruto !== "object") return out;
  for (const [fonte, mapa] of Object.entries(bruto as Record<string, unknown>)) {
    if (!mapa || typeof mapa !== "object") continue;
    out[fonte] = {};
    for (const [id, titulo] of Object.entries(mapa as Record<string, unknown>)) {
      if (typeof titulo === "string" && titulo.trim()) out[fonte][id] = titulo;
    }
  }
  return out;
}

/**
 * Confere o que vem do disco E do renderer: nome vazio, id repetido ou
 * atribuição pra categoria que não existe são descartados em vez de quebrar
 * a lista inteira.
 */
export function validaCustom(bruto: unknown): CategoriasCustom {
  const out: CategoriasCustom = { categories: [], assign: {} };
  if (!bruto || typeof bruto !== "object") return out;
  const b = bruto as { categories?: unknown; assign?: unknown };
  const ids = new Set<string>();
  if (Array.isArray(b.categories)) {
    for (const c of b.categories) {
      const id = typeof c?.id === "string" ? c.id.trim() : "";
      const name = typeof c?.name === "string" ? c.name.trim().slice(0, 80) : "";
      if (!id || !name || ids.has(id)) continue;
      ids.add(id);
      out.categories.push({ id, name });
    }
  }
  if (b.assign && typeof b.assign === "object") {
    for (const [chave, cat] of Object.entries(b.assign as Record<string, unknown>)) {
      if (typeof cat === "string" && ids.has(cat)) out.assign[chave] = cat;
    }
  }
  return out;
}

export function loadCustomCategories(root: string): CategoriasCustom {
  return lerArquivoCategorias(root).custom;
}

export function saveCustomCategories(root: string, custom: unknown): CategoriasCustom {
  const dados = lerArquivoCategorias(root);
  dados.custom = validaCustom(custom);
  gravarArquivoCategorias(root, dados);
  return dados.custom;
}

/**
 * Título da categoria de cada mod na fonte ativa, por id numérico.
 * Só pergunta à fonte pelos ids que ainda não estão guardados, em lote.
 * Sem rede, devolve o que já tinha: categoria é enfeite, não pode travar nada.
 */
export async function fetchModCategories(root: string, ids: number[]): Promise<Record<string, string>> {
  const dados = lerArquivoCategorias(root);
  const daFonte = (dados.fonte[activeSource.key] ??= {});
  const faltando = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0).map(String))].filter(
    (id) => !(id in daFonte)
  );

  if (faltando.length > 0) {
    const budget = newForgeBudget(faltando.length);
    let achou = false;
    for (const fatia of fatiarPorTamanho(faltando, 1500, 50)) {
      const url = new URL(`${activeSource.apiBase}/mods`);
      url.searchParams.set("filter[id]", fatia.join(","));
      url.searchParams.set("per_page", "50");
      const json = await forgeFetchJson(url.toString(), budget);
      for (const mod of Array.isArray(json?.data) ? json.data : []) {
        const titulo = mod?.category?.title;
        if (mod?.id !== undefined && typeof titulo === "string" && titulo.trim()) {
          daFonte[String(mod.id)] = titulo.trim();
          achou = true;
        }
      }
    }
    if (achou) {
      try {
        // Relê ANTES de gravar e só troca a parte da fonte. A consulta leva
        // segundos, e nesse meio tempo o usuário pode ter mexido nas categorias
        // dele; gravar o "dados" lido lá no começo apagava essas mudanças.
        const atual = lerArquivoCategorias(root);
        atual.fonte[activeSource.key] = { ...(atual.fonte[activeSource.key] ?? {}), ...daFonte };
        gravarArquivoCategorias(root, atual);
      } catch {
        // sem gravar, a próxima abertura pergunta de novo; nada quebra
      }
    }
  }

  const out: Record<string, string> = {};
  for (const id of ids) if (daFonte[String(id)]) out[String(id)] = daFonte[String(id)];
  return out;
}

/**
 * Esquece o casamento gravado pra uma pasta de mod.
 *
 * O cache é chaveado pelo nome da PASTA, e sobrevivia à remoção do mod. Como o
 * catálogo usa esse casamento pra decidir se você já tem um mod, um mod
 * removido continuava aparecendo como instalado, com o botão dizendo
 * "Reinstalar". A solução que a comunidade achou era apagar a linha do
 * .spt-mod-manager-forge-match.json na mão — o que confirma o diagnóstico e
 * indica onde limpar.
 */
export function forgetForgeMatch(root: string, folderName: string): void {
  try {
    const cache = loadForgeMatchCache(root);
    if (!(folderName in cache)) return;
    delete cache[folderName];
    saveForgeMatchCache(root, cache);
  } catch {
    // cache é otimização: falhar aqui não pode derrubar a remoção do mod
  }
}

export function saveForgeMatchCache(root: string, cache: Record<string, MatchCacheEntry>): void {
  try {
    gravarMeta(root, "forge-match", cache);
  } catch {
    // cache é otimização, não pode derrubar a checagem se falhar ao gravar
  }
}

/**
 * Lê o que a pessoa colou no "Vincular à página do mod": id puro, endereço da
 * página com id (/mod/791/sain, /mods/791) ou só com slug (/mods/sain, como na
 * Forge Alt). Devolve o que der pra tirar dali; quem confirma é a API.
 */
export function parseForgeModReference(entrada: string): { id?: number; slug?: string } | null {
  const texto = entrada.trim();
  if (!texto) return null;
  if (/^\d+$/.test(texto)) {
    const id = Number(texto);
    return Number.isSafeInteger(id) && id > 0 ? { id } : null;
  }
  let caminho = texto;
  try {
    caminho = new URL(texto).pathname;
  } catch {
    // não é URL: trata como caminho ou slug solto
  }
  const partes = caminho.split(/[/#?]/).filter(Boolean);
  const i = partes.findIndex((p) => p === "mod" || p === "mods");
  const resto = i >= 0 ? partes.slice(i + 1) : partes;
  if (resto.length === 0) return null;
  if (/^\d+$/.test(resto[0])) {
    const id = Number(resto[0]);
    return Number.isSafeInteger(id) && id > 0 ? { id, slug: resto[1] } : null;
  }
  const slug = resto[0].toLowerCase();
  return /^[a-z0-9][a-z0-9-_.]*$/.test(slug) ? { slug } : null;
}

/** Confirma na fonte ativa que o mod existe, pelo id ou pelo slug exato. */
export async function resolverReferenciaForge(ref: { id?: number; slug?: string }): Promise<{ id: number; name: string } | null> {
  const budget = newForgeBudget(2);
  const url = new URL(`${activeSource.apiBase}/mods`);
  if (ref.id) url.searchParams.set("filter[id]", String(ref.id));
  else if (ref.slug) url.searchParams.set("filter[slug]", ref.slug);
  else return null;
  url.searchParams.set("per_page", "50");
  const json = await forgeFetchJson(url.toString(), budget);
  const lista: any[] = Array.isArray(json?.data) ? json.data : [];
  // filter[slug] é fuzzy: só serve o slug IGUAL ao pedido.
  const achado = ref.id
    ? lista.find((m) => Number(m?.id) === ref.id)
    : lista.find((m) => typeof m?.slug === "string" && m.slug.toLowerCase() === ref.slug);
  if (!achado || !Number.isInteger(Number(achado.id))) return null;
  return { id: Number(achado.id), name: typeof achado.name === "string" ? achado.name : String(achado.id) };
}

/**
 * "Vincular à página do mod": a pessoa diz qual mod do catálogo é este, e
 * opcionalmente qual versão está instalada. Pedido do raydenx, pra mods sem
 * package.json ou sem versão, que a busca automática não acha ou não compara.
 *
 * Guardado no mesmo cache de casamento (por nome original da pasta), marcado
 * como manual pra que a checagem nunca o troque.
 */
export async function setManualForgeMatch(
  root: string,
  folderName: string,
  referencia: string,
  versao?: string
): Promise<{ success: boolean; message: string; modName?: string }> {
  const ref = parseForgeModReference(referencia);
  if (!ref) return { success: false, message: "Paste the mod's page address or its numeric id." };
  const achado = await resolverReferenciaForge(ref);
  if (!achado) return { success: false, message: `Couldn't find that mod on ${activeSource.label}.` };
  const cache = loadForgeMatchCache(root);
  const anterior = cache[folderName] ?? { ids: {} };
  const misses = { ...(anterior.misses ?? {}) };
  delete misses[activeSource.key];
  const v = typeof versao === "string" ? versao.trim().slice(0, 64) : "";
  const entrada: MatchCacheEntry = {
    ids: { ...anterior.ids, [activeSource.key]: String(achado.id) },
    manual: { ...(anterior.manual ?? {}), [activeSource.key]: true }
  };
  if (Object.keys(misses).length) entrada.misses = misses;
  if (v) entrada.version = v;
  cache[folderName] = entrada;
  saveForgeMatchCache(root, cache);
  return { success: true, message: `Linked to "${achado.name}".`, modName: achado.name };
}

/** Nome que o scan usa como chave do cache (pasta sem prefixo de ordem, dll sem extensão). */
export function nomeOriginalDaPasta(id: string, type: ModType): string {
  if (type === "server") return stripLoadOrderPrefix(id).cleanName;
  return id.replace(/\.dll$/i, "");
}

/** Tira só a versão informada à mão; o vínculo com a página fica. */
export function esquecerVersaoManual(root: string, folderName: string): void {
  try {
    const cache = loadForgeMatchCache(root);
    if (!cache[folderName]?.version) return;
    delete cache[folderName].version;
    saveForgeMatchCache(root, cache);
  } catch {
    // é anotação: falhar aqui não derruba a instalação
  }
}

/**
 * Só a versão instalada, sem mexer no vínculo com a página (pedido do raydenx:
 * mod que o app já reconhece certo, mas que não informa a versão). Vazio apaga.
 */
export function setManualVersion(root: string, folderName: string, versao: string): { success: boolean; message: string } {
  const v = versao.trim().slice(0, 64);
  const cache = loadForgeMatchCache(root);
  const entrada = cache[folderName] ?? { ids: {} };
  if (v) entrada.version = v;
  else delete entrada.version;
  cache[folderName] = entrada;
  saveForgeMatchCache(root, cache);
  return { success: true, message: v ? `Installed version set to ${v}.` : "Installed version cleared." };
}

/** Desfaz o vínculo manual (e a versão informada) desta pasta. */
export function clearManualForgeMatch(root: string, folderName: string): void {
  const cache = loadForgeMatchCache(root);
  const entrada = cache[folderName];
  if (!entrada) return;
  // Some o id escolhido à mão também: deixar ele lá faria a busca continuar
  // usando o vínculo que a pessoa acabou de desfazer.
  for (const fonte of Object.keys(entrada.manual ?? {})) delete entrada.ids[fonte];
  delete entrada.manual;
  delete entrada.version;
  cache[folderName] = entrada;
  saveForgeMatchCache(root, cache);
}

/**
 * Quais mods do catálogo são compatíveis com o Fika, por id. Pra filtrar a
 * lista de INSTALADOS (o catálogo já filtra no servidor). Fica só em memória:
 * a marcação muda quando o autor atualiza a página, e uma consulta em lote por
 * 50 mods a cada sessão é barato.
 */
const fikaPorFonte = new Map<string, Map<string, boolean | null>>();

export async function fetchModFika(ids: number[]): Promise<Record<string, boolean | null>> {
  const daFonte = fikaPorFonte.get(activeSource.key) ?? new Map<string, boolean | null>();
  fikaPorFonte.set(activeSource.key, daFonte);
  const faltando = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0).map(String))].filter((id) => !daFonte.has(id));
  if (faltando.length > 0) {
    const budget = newForgeBudget(faltando.length);
    for (const fatia of fatiarPorTamanho(faltando, 1500, 50)) {
      const url = new URL(`${activeSource.apiBase}/mods`);
      url.searchParams.set("filter[id]", fatia.join(","));
      url.searchParams.set("per_page", "50");
      const json = await forgeFetchJson(url.toString(), budget);
      if (!json) continue; // sem rede: tenta de novo da próxima vez
      const vistos = new Set<string>();
      for (const mod of Array.isArray(json?.data) ? json.data : []) {
        if (mod?.id === undefined) continue;
        vistos.add(String(mod.id));
        daFonte.set(String(mod.id), typeof mod.fika_compatibility === "boolean" ? mod.fika_compatibility : null);
      }
      // Pedido e não veio: não existe nesta fonte. Anota pra não perguntar de novo.
      for (const id of fatia) if (!vistos.has(id)) daFonte.set(id, null);
    }
  }
  const out: Record<string, boolean | null> = {};
  for (const id of ids) {
    const v = daFonte.get(String(id));
    if (v !== undefined) out[String(id)] = v;
  }
  return out;
}

/**
 * Lê o blocking_mods da fonte. Formato conferido no sp-mod (nov/2026):
 *   { mod_id, mod_guid, mod_name, current_version, constraint, incompatible_with }
 * Cada campo é conferido: lista vinda de fora não derruba a checagem.
 */
export function paraBloqueadores(
  bruto: unknown,
  nomeLocal: (guid: string | undefined, nome: string | undefined) => string
): BlockingMod[] | undefined {
  if (!Array.isArray(bruto)) return undefined;
  const out: BlockingMod[] = [];
  for (const b of bruto) {
    if (!b || typeof b !== "object") continue;
    const guid = typeof b.mod_guid === "string" ? b.mod_guid : undefined;
    const nome = typeof b.mod_name === "string" ? b.mod_name : undefined;
    if (!guid && !nome) continue;
    out.push({
      name: nomeLocal(guid, nome),
      modId: Number.isInteger(Number(b.mod_id)) && Number(b.mod_id) > 0 ? Number(b.mod_id) : undefined,
      version: typeof b.current_version === "string" ? b.current_version : undefined,
      constraint: typeof b.constraint === "string" ? b.constraint.slice(0, 60) : undefined
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Acrescenta aos incompatíveis a faixa de SPT que a versão instalada declara,
 * e se ela serve noutro patch do mesmo 4.1 (pedido do Дмитрий: o UnityToolkit
 * declara "4.1.5" exato e aparecia como incompatível no 4.1.6, sem dizer por
 * quê). Uma consulta por até 50 mods; sem rede, devolve a lista como veio.
 */
async function comFaixaDeclarada(itens: ForgeUpdateItem[], sptVersion: string): Promise<ForgeUpdateItem[]> {
  const ids = [...new Set(itens.map((i) => i.modId).filter((id): id is number => id !== undefined))].map(String);
  if (ids.length === 0) return itens;
  const faixaPorMod = new Map<string, Map<string, string>>();
  try {
    const budget = newForgeBudget(ids.length);
    for (const fatia of fatiarPorTamanho(ids, 1500, 50)) {
      const url = new URL(`${activeSource.apiBase}/mods`);
      url.searchParams.set("filter[id]", fatia.join(","));
      url.searchParams.set("include", "versions");
      url.searchParams.set("per_page", "50");
      const json = await forgeFetchJson(url.toString(), budget);
      for (const mod of Array.isArray(json?.data) ? json.data : []) {
        const porVersao = new Map<string, string>();
        for (const v of Array.isArray(mod?.versions) ? mod.versions : []) {
          if (typeof v?.version === "string" && typeof v?.spt_version_constraint === "string") {
            porVersao.set(v.version, v.spt_version_constraint);
          }
        }
        faixaPorMod.set(String(mod?.id), porVersao);
      }
    }
  } catch {
    return itens;
  }
  return itens.map((i) => {
    const faixa = i.modId !== undefined && i.currentVersion ? faixaPorMod.get(String(i.modId))?.get(i.currentVersion) : undefined;
    if (!faixa) return i;
    return { ...i, declaredSpt: faixa, nearMiss: quaseSatisfaz(faixa, sptVersion) };
  });
}

/**
 * Link de download de uma versão específica de um mod. Pro "Atualizar mesmo
 * assim" (pedido do Vorax): a resposta de update bloqueado não traz link, mas
 * a lista de versões do mod traz.
 */
export async function resolveVersionDownloadLink(modId: number, versao: string): Promise<string | null> {
  if (!Number.isInteger(modId) || modId <= 0 || !versao) return null;
  const url = new URL(`${activeSource.apiBase}/mods`);
  url.searchParams.set("filter[id]", String(modId));
  url.searchParams.set("include", "versions");
  url.searchParams.set("per_page", "1");
  const json = await forgeFetchJson(url.toString(), newForgeBudget(1));
  const mod = Array.isArray(json?.data) ? json.data.find((m: any) => Number(m?.id) === modId) : undefined;
  const alvo = (Array.isArray(mod?.versions) ? mod.versions : []).find((v: any) => v?.version === versao);
  return typeof alvo?.link === "string" && alvo.link ? alvo.link : null;
}

export async function matchForgeMods(
  input: (string | { folderName: string; guid?: string; id?: number })[],
  onProgress?: (done: number, total: number) => void,
  cacheRoot?: string
): Promise<Map<string, ForgeMatch> & { notChecked?: Set<string> }> {
  const t0 = Date.now();
  resetForgeStats();
  const cache = cacheRoot ? loadForgeMatchCache(cacheRoot) : {};
  console.log(`[checagem] cacheRoot=${cacheRoot ?? "(nenhum!)"} entradas no cache=${Object.keys(cache).length}`);
  const entries = input
    .map((v) =>
      typeof v === "string" ? { folderName: v, guid: undefined as string | undefined, id: undefined as number | undefined } : { ...v }
    )
    // Mod já resolvido numa checagem anterior, na fonte ATIVA (ou numa que herdou
    // a numeração da Forge original).
    .map((e) => ({
      ...e,
      // Id que veio junto (perfil exportado com o id do catálogo) vale como cache:
      // é o casamento exato, sem busca por nome.
      cachedId: e.id !== undefined && e.id > 0 ? String(e.id) : cachedIdFor(cache[e.folderName], activeSource.key),
      // Procurado a fundo há pouco e não encontrado: entra nos lotes (que são
      // baratos) mas pula a cadeia lenta de estratégias por nome.
      missRecente: missAindaVale(cache[e.folderName], activeSource.key)
    }));

  const pulaBuscaLenta = new Set(entries.filter((e) => e.missRecente).map((e) => e.folderName));
  // Vinculados à mão: vale só o id escolhido. Se ele sumiu do catálogo, melhor
  // "não encontrado" do que a busca por nome casar com outro mod por conta própria.
  const soVinculoManual = new Set(
    entries.filter((e) => e.cachedId && cache[e.folderName]?.manual?.[activeSource.key]).map((e) => e.folderName)
  );
  const folderNames = entries.map((e) => e.folderName);
  const budget = newForgeBudget(folderNames.length);
  const matched = new Map<string, ForgeMatch>();
  // Mods que o orçamento de requisições não alcançou — diferente de "procurado e não
  // achado", e a UI precisa dizer isso com honestidade.
  const notChecked = new Set<string>();
  // O progresso conta MODS RESOLVIDOS, não tentativas. Contar tentativas dava um total
  // de "mods x 4 estratégias" (552 pra 136 mods), que na tela parecia uma quantidade
  // absurda de mods — e escondia o fato de que, com GUID, a maioria resolve de primeira,
  // numa requisição em lote só. Um mod conta como pronto quando casa, ou quando esgota
  // todas as estratégias.
  let exhausted = 0;
  const reportProgress = () =>
    onProgress?.(Math.min(matched.size + exhausted, folderNames.length), folderNames.length);
  const candidatesByName = new Map<string, MatchCandidates>();
  for (const folderName of folderNames) {
    candidatesByName.set(folderName, buildMatchCandidates(folderName));
  }

  // --- Passo 0: GUID (exato e em lote de verdade) ---
  // De longe o melhor caminho: filter[guid] aceita lista separada por vírgula e não é
  // fuzzy, então dezenas de mods se resolvem numa requisição só, sem chute por nome.
  // Só funciona pra mods que declaram GUID (SPT 4.0); o resto cai nos passos seguintes.
  // Lote por ID numérico: cobre tudo que já foi resolvido antes, inclusive mods sem guid.
  const cachedEntries = entries.filter((e) => e.cachedId);
  if (cachedEntries.length > 0) {
    const byId = new Map<string, any>();
    for (const entry of await fetchForgeByIds(cachedEntries.map((e) => e.cachedId!), budget)) {
      if (entry?.id !== undefined) byId.set(String(entry.id), entry);
    }
    for (const entry of cachedEntries) {
      const hit = byId.get(String(entry.cachedId));
      if (hit) matched.set(entry.folderName, toForgeMatch(hit, "exact"));
    }
    reportProgress();
  }

  const guidEntries = entries.filter((e) => e.guid && !matched.has(e.folderName) && !soVinculoManual.has(e.folderName));
  if (guidEntries.length > 0) {
    const byGuid = new Map<string, any>();
    for (const entry of await fetchForgeByGuids(guidEntries.map((e) => e.guid!), budget)) {
      if (entry?.guid) byGuid.set(String(entry.guid).toLowerCase(), entry);
    }
    for (const entry of guidEntries) {
      const hit = byGuid.get(String(entry.guid).toLowerCase());
      if (hit) matched.set(entry.folderName, toForgeMatch(hit, "exact"));
    }
    reportProgress(); // com GUID, a maioria já fica pronta aqui
  }

  // --- Busca por nome, mod a mod ---
  //
  // São no MÁXIMO 2 requisições por mod: o filtro por nome e, se falhar, a busca textual.
  //
  // A estratégia por slug foi removida: o slug da Forge é derivado do nome PUBLICADO, que
  // é justamente o que a gente não sabe. Conferido na API real — o slug do SAIN é
  // "sain-solarints-ai-modifications-full-ai-combat-system-replacement", enquanto o do
  // Wedge é só "wedge". Ou seja, o slug só acerta quando é igual ao nome, e nesse caso a
  // busca por nome já acha. Em compensação ela custava até 2 requisições por mod.
  //
  // Isso importa porque o orçamento é limitado pelo rate limit da Forge: com 6 requisições
  // por mod, uma instalação de 136 mods estourava o orçamento na metade da lista, e os
  // mods restantes eram reportados como "não encontrado" sem nunca terem sido consultados.
  for (const [folderName, cand] of candidatesByName) {
    if (matched.has(folderName)) continue; // já resolvido pelos lotes de id/guid
    if (budget.aborted) break;
    if (soVinculoManual.has(folderName)) {
      exhausted++;
      reportProgress();
      continue;
    }
    if (pulaBuscaLenta.has(folderName)) {
      // Já procuramos tudo por este nos últimos dias e não existe no catálogo.
      // Repetir gastaria segundos pra chegar na mesma resposta.
      exhausted++;
      reportProgress();
      continue;
    }

    // 1) filtro por nome (fuzzy — o resultado SEMPRE passa por verificação)
    for (const name of cand.strictNames) {
      const hits = await fetchForgeByFuzzyFilter("name", name, budget);
      const exact = hits.find((entry) => normalizeForCompare(entry?.name ?? "") === normalizeForCompare(name));
      const hit = exact ?? hits.find((entry) => isPlausibleMatch(entry, name, cand.authorHint));
      if (hit) {
        matched.set(folderName, toForgeMatch(hit, exact ? "exact" : "derived"));
        break;
      }
      if (budget.aborted) break;
    }

    // 2) nome sem o prefixo do autor ("Tyfon.UIFixes" -> "UI Fixes")
    //
    // Aqui a verificação é mais rígida: sem o autor, o nome vira genérico ("Pause",
    // "Skipper") e um prefixo qualquer casaria com o mod errado. Só aceita se o nome
    // publicado for igual, ou se o autor na Forge confirmar.
    if (!matched.has(folderName) && !budget.aborted) {
      for (const name of cand.looseNames.slice(0, 1)) {
        const hits = await fetchForgeByFuzzyFilter("name", name, budget);
        const hit = hits.find((entry) => {
          const target = normalizeForCompare(name);
          const forgeName = normalizeForCompare(String(entry?.name ?? ""));
          const forgeNameNoTag = normalizeForCompare(String(entry?.name ?? "").replace(/^\[[^\]]+\]\s*/, ""));
          if (forgeName === target || forgeNameNoTag === target) return true;
          const owner = normalizeForCompare(String(entry?.owner?.name ?? ""));
          return !!cand.authorHint && !!owner && owner === normalizeForCompare(cand.authorHint);
        });
        if (hit) {
          matched.set(folderName, toForgeMatch(hit, "derived"));
          break;
        }
        if (budget.aborted) break;
      }
    }

    // 3) busca textual, último recurso
    if (!matched.has(folderName) && !budget.aborted) {
      const term = cand.looseNames[0] ?? cand.strictNames[0];
      if (term) {
        const url = new URL(`${activeSource.apiBase}/mods`);
        url.searchParams.set("query", term);
        url.searchParams.set("per_page", "5");
        url.searchParams.set("include", "versions");
              const json = await forgeFetchJson(url.toString(), budget);
        const hit = (json?.data || []).find((entry: any) => isPlausibleMatch(entry, term, cand.authorHint));
        if (hit) matched.set(folderName, toForgeMatch(hit, "derived"));
      }
    }

    if (!matched.has(folderName)) {
      // Só conta como "procurado e não achado" se realmente deu pra procurar. Se o
      // orçamento acabou, esse mod não foi consultado — e dizer "não encontrado" nesse
      // caso é mentira.
      if (budget.aborted || budget.remaining <= 0) notChecked.add(folderName);
      else exhausted++;
    }
    reportProgress();
  }

  // Mods que sobraram sem ser consultados (orçamento acabou antes de chegar neles).
  for (const [folderName] of candidatesByName) {
    if (!matched.has(folderName) && !notChecked.has(folderName) && (budget.aborted || budget.remaining <= 0)) {
      notChecked.add(folderName);
    }
  }

  // Fecha o progresso: se o orçamento foi interrompido, sobram mods que não foram nem
  // casados nem esgotados — a operação acabou de qualquer forma.
  exhausted = folderNames.length - matched.size;
  reportProgress();

  if (cacheRoot) {
    // Guarda o identificador de quem foi resolvido pelas estratégias lentas, pra que a
    // próxima checagem já encontre esses mods na consulta em lote.
    // Grava sob a chave da fonte ATIVA, preservando o que outras fontes já
    // resolveram pro mesmo mod — trocar de fonte e voltar não deve custar a
    // primeira checagem lenta de novo.
    const updated: Record<string, MatchCacheEntry> = { ...cache };
    const agora = new Date().toISOString();

    for (const [folderName, match] of matched) {
      if (!match.modId) continue;
      const anterior = updated[folderName] ?? { ids: {} };
      // Vínculo manual manda: a busca nunca troca o que a pessoa escolheu.
      if (anterior.manual?.[activeSource.key]) continue;
      const misses = { ...(anterior.misses ?? {}) };
      // Achou agora: apaga a anotação de "não existe" desta fonte, senão ela
      // continuaria pulando a busca caso o id saia do cache depois.
      delete misses[activeSource.key];
      updated[folderName] = {
        ...anterior,
        ids: { ...anterior.ids, [activeSource.key]: String(match.modId) },
        misses: Object.keys(misses).length ? misses : undefined
      };
      if (!updated[folderName].misses) delete updated[folderName].misses;
    }

    // Anota quem esgotou a busca sem achar. Só quem foi REALMENTE procurado: mod
    // que ficou de fora por falta de orçamento (notChecked) não é "não existe", e
    // marcá-lo faria a próxima checagem pular um mod que nunca chegou a ser visto.
    for (const folderName of folderNames) {
      if (matched.has(folderName) || notChecked.has(folderName)) continue;
      if (pulaBuscaLenta.has(folderName)) continue; // mantém a data original
      const anterior = updated[folderName] ?? { ids: {} };
      if (anterior.manual?.[activeSource.key]) continue; // vinculado à mão: não é "não existe"
      updated[folderName] = {
        ...anterior,
        misses: { ...(anterior.misses ?? {}), [activeSource.key]: agora }
      };
    }

    saveForgeMatchCache(cacheRoot, updated);
  }

  const total = Date.now() - t0;
  const comId = entries.filter((e) => e.cachedId).length;
  const comGuid = entries.filter((e) => e.guid).length;
  console.log(
    `[checagem] ${folderNames.length} mods em ${(total / 1000).toFixed(1)}s | ` +
      `${forgeStats.requisicoes} requisições (${(forgeStats.msEsperando / 1000).toFixed(1)}s esperando o limite, ` +
      `${(forgeStats.msNaRede / 1000).toFixed(1)}s de rede, ` +
      `${(forgeStats.ms429 / 1000).toFixed(1)}s parado por 429 x${forgeStats.n429})`
  );
  console.log(
    `[checagem] consultas em lote que voltaram VAZIAS: ${forgeStats.respostasVazias}` +
      (forgeStats.respostasVazias ? "  <-- a fonte provavelmente não aceita vários valores por vírgula" : "")
  );
  console.log(
    `[checagem] entraram com id em cache: ${comId} | com guid próprio: ${comGuid} | ` +
      `pularam por falha recente: ${pulaBuscaLenta.size} | casaram: ${matched.size} | não achados: ${folderNames.length - matched.size - notChecked.size}`
  );
  for (const [rotulo, v] of [...forgeStats.porEndpoint.entries()].sort((a, b) => b[1].n - a[1].n)) {
    console.log(`[checagem]   ${String(v.n).padStart(4)}x  ${(v.ms / 1000).toFixed(1)}s  ${rotulo}`);
  }

  (matched as Map<string, ForgeMatch> & { notChecked?: Set<string> }).notChecked = notChecked;
  return matched;
}

async function findForgeModInfo(
  name: string,
  sptVersion?: string
): Promise<{ identifier: string; latestVersion?: string; latestVersionLink?: string; forgeName?: string } | null> {
  try {
    const url = new URL(`${activeSource.apiBase}/mods`);
    url.searchParams.set("filter[name]", name);
    url.searchParams.set("per_page", "1");
    url.searchParams.set("include", "versions");
    url.searchParams.set("fields", "id,guid,name");
    if (sptVersion?.trim()) url.searchParams.set("filter[spt_version]", sptVersion.trim());
    const res = await forgeFetch(url.toString());
    if (!res.ok) return null;
    const json: any = await lerJson(res, activeSource.label);
    const match = json?.data?.[0];
    if (!match) return null;
    const identifier = typeof match.guid === "string" ? match.guid : String(match.id);
    const versions = Array.isArray(match.versions) ? match.versions : [];
    const latest = versions[0];
    return {
      identifier,
      latestVersion: latest?.version,
      latestVersionLink: latest?.link,
      forgeName: typeof match.name === "string" ? match.name : undefined
    };
  } catch {
    return null;
  }
}

// Acha, pelo nome (o mesmo casamento exato usado na checagem de atualização), o link de
// download da versão mais recente de um mod na Forge — usado pra "restaurar" uma modlist
// importada baixando automaticamente o que estiver faltando.
/**
 * Versão em LOTE da busca por link de download, usada pra restaurar uma modlist.
 *
 * Antes o restaurador chamava findForgeDownloadForName uma vez por mod. Cada chamada
 * criava um orçamento NOVO, então a proteção de "desistir depois de 3 respostas 429"
 * reiniciava a cada mod: bastava a API começar a limitar pra que cada um dos 118 mods
 * esperasse o Retry-After (até 35s) por conta própria. Compartilhando um orçamento só,
 * a operação inteira desiste junto e termina em tempo previsível.
 */
/**
 * Uma dependência de um mod, já resolvida contra o que está instalado.
 *
 * O `status` é o campo que a interface usa pra decidir o que dizer, e existe
 * porque "faltando" não é a única situação: um mod pode estar instalado numa
 * versão velha demais, que é o caso mais traiçoeiro — instala, não reclama, e
 * não funciona.
 */
export interface ModDependencyInfo {
  id: number;
  guid: string;
  /** Nome publicado ("WTT - CommonLib"), não o GUID: é o que vai na tela. */
  name: string;
  slug?: string;
  /** A fonte declara que os dois NÃO convivem. */
  conflict: boolean;
  /** Versão mais nova COMPATÍVEL com a instância (a API já filtra por spt_version). */
  version?: string;
  downloadLink?: string;
  sizeBytes?: number;
  status: "installed" | "outdated" | "missing" | "unavailable";
  installedVersion?: string;
  /** Nome da pasta instalada, pra que a mensagem fale do que o usuário vê. */
  installedName?: string;
  /** Profundidade na árvore: 0 é dependência direta, 1+ é dependência de dependência. */
  depth: number;
  /**
   * Mods JÁ INSTALADOS que também exigem esta dependência.
   *
   * Existe por causa de um conflito real do ecossistema: dois mods podem fixar
   * versões diferentes da mesma lib (o Scorpion pede CommonLib 3.0.3, o
   * ContentBackport pede 3.0.4), e só uma fica no disco. Atualizar pra
   * satisfazer um pode tirar o outro da versão que o autor testou. Mostrar
   * quem mais usa deixa a decisão com o usuário em vez de no escuro.
   */
  usedBy?: string[];
}

/**
 * Pergunta à fonte o que uma versão específica de um mod exige, e cruza com o
 * que está instalado.
 *
 * Por que passar a VERSÃO e não só o id: o que um mod exige muda entre versões.
 * O WTT-ContentBackport 2.0.1 pede CommonLib 3.0.4, mas a cópia 1.x instalada na
 * máquina pede 3.0.2. Perguntar pelo id sozinho responderia a pergunta errada.
 *
 * O spt_version vai junto porque a API filtra a compatibilidade por ele: o
 * `latest_compatible_version` que volta não é a última versão publicada, é a
 * última que SERVE nesta instância. Isso evita oferecer um download que não
 * roda — e evita ter que refazer essa checagem aqui.
 *
 * Devolve lista vazia em qualquer falha. Uma dependência que não deu pra
 * consultar não pode virar bloqueio: o usuário veio instalar um mod, e a
 * checagem é um auxílio, não um pedágio.
 */
/**
 * Descobre o endereço da página de um mod na fonte.
 *
 * A URL exige o slug ("/mod/902/bigbrain"); só o id devolve 404. O registro não
 * guarda slug, e derivar do nome publicado seria chute — "UI Fixes" vira
 * "ui-fixes" e acerta, mas nome com pontuação ou acento não tem regra óbvia.
 *
 * A própria API já devolve o endereço pronto em `detail_url`, então a resposta
 * certa é perguntar. Custa uma requisição no clique, e nesse momento o usuário
 * está indo pro navegador de qualquer jeito.
 *
 * Só resolve o endereço; quem abre é o main, que tem a allowlist.
 */
function numeroOuNada(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export async function resolveForgeModPageUrl(modId: number): Promise<string | null> {
  try {
    const url = new URL(`${activeSource.apiBase}/mods`);
    url.searchParams.set("filter[id]", String(modId));
    const json = await forgeFetchJson(url.toString(), newForgeBudget(1));
    const entrada = Array.isArray(json?.data) ? json.data[0] : undefined;
    if (typeof entrada?.detail_url === "string" && entrada.detail_url) return entrada.detail_url;
    if (typeof entrada?.slug === "string" && entrada.slug) return `${activeSource.siteUrl}mod/${modId}/${entrada.slug}`;
    return null;
  } catch {
    return null;
  }
}

export async function fetchModDependencies(
  modId: number | string,
  modVersion: string,
  sptVersion: string | undefined,
  instalados: { guid?: string; name: string; version?: string; requiresGuids?: string[] }[]
): Promise<ModDependencyInfo[]> {
  const chave = `${modId}:${modVersion}`;
  const mapa = await fetchModDependenciesBatch([chave], sptVersion, instalados);
  return mapa[chave] ?? [];
}

/**
 * A mesma consulta, para vários mods de uma vez.
 *
 * O endpoint aceita as chaves separadas por vírgula e devolve uma entrada por
 * chave, inclusive vazia para quem não tem dependência — verificado contra o
 * sp-mod. Isso é o que torna viável marcar a lista inteira de resultados da
 * busca: uma requisição por página em vez de uma por mod, que estouraria o
 * limite de taxa e seria abuso do servidor da fonte.
 *
 * As chaves vêm no formato `id:versao`, porque o que um mod exige muda entre
 * versões.
 */
export async function fetchModDependenciesBatch(
  chaves: string[],
  sptVersion: string | undefined,
  instalados: { guid?: string; name: string; version?: string; requiresGuids?: string[] }[]
): Promise<Record<string, ModDependencyInfo[]>> {
  const out: Record<string, ModDependencyInfo[]> = {};
  if (chaves.length === 0) return out;

  // Fatia pra não montar uma URL absurda numa página cheia. O corte é por tamanho
  // codificado da URL, com teto de 25 itens: contar itens sozinho não protege, porque
  // chave longa demais estoura antes de chegar aos 25 (foi a causa do 414).
  const fatias = fatiarPorTamanho(chaves, 1500, 25);
  const budget = newForgeBudget(fatias.length);
  for (const fatia of fatias) {
    const url = new URL(`${activeSource.apiBase}/mods/dependencies`);
    url.searchParams.set("mods", fatia.join(","));
    if (sptVersion) url.searchParams.set("spt_version", sptVersion);
    const json = await forgeFetchJson(url.toString(), budget);
    for (const chave of fatia) {
      out[chave] = resolveModDependencies(json, chave, instalados);
    }
  }
  return out;
}

/**
 * A parte pura do fetchModDependencies: recebe o JSON já baixado e resolve
 * contra o instalado. Separado pra ser testável sem rede — a lógica de status
 * é onde mora o risco de aviso falso, e é ela que precisa de teste.
 */
export function resolveModDependencies(
  json: any,
  chave: string,
  instalados: { guid?: string; name: string; version?: string; requiresGuids?: string[] }[]
): ModDependencyInfo[] {
  const raiz = json?.data?.[chave];
  if (!Array.isArray(raiz)) return [];

  // Índice do que está instalado, por GUID. O GUID é o que amarra a resposta da
  // API à leitura do DLL sem heurística nenhuma — os dois falam o mesmo
  // "com.wtt.commonlib".
  const porGuid = new Map<string, { name: string; version?: string }>();
  // Índice inverso: dado um GUID, quem já instalado o exige.
  const dependentes = new Map<string, string[]>();
  for (const m of instalados) {
    if (m.guid) porGuid.set(m.guid.toLowerCase(), { name: m.name, version: m.version });
    for (const req of m.requiresGuids ?? []) {
      const chaveReq = req.toLowerCase();
      const lista = dependentes.get(chaveReq) ?? [];
      if (!lista.includes(m.name)) lista.push(m.name);
      dependentes.set(chaveReq, lista);
    }
  }

  const out: ModDependencyInfo[] = [];
  const vistos = new Set<string>();

  // A API aninha a árvore inteira em `dependencies`. Achatamos preservando a
  // profundidade, porque a interface quer mostrar "precisa de X, que precisa de
  // Y" sem esconder o Y nem tratá-lo como se fosse pedido direto.
  const anda = (nos: any[], depth: number) => {
    for (const n of nos) {
      const guid = typeof n?.guid === "string" ? n.guid : "";
      if (!guid || vistos.has(guid.toLowerCase())) continue;
      vistos.add(guid.toLowerCase());

      const lvc = n?.latest_compatible_version;
      const version = typeof lvc?.version === "string" ? lvc.version : undefined;
      const downloadLink = typeof lvc?.link === "string" ? lvc.link : undefined;
      const instalado = porGuid.get(guid.toLowerCase());

      let status: ModDependencyInfo["status"];
      if (!instalado) {
        // Sem link, nem adianta oferecer: a fonte não tem versão que sirva.
        status = downloadLink ? "missing" : "unavailable";
      } else if (instalado.version && version && compareVersions(instalado.version, version) < 0) {
        status = downloadLink ? "outdated" : "installed";
      } else {
        // Sem versão lida do DLL (o heap #US deduplica literais e às vezes ela
        // não existe), não dá pra afirmar que está velha. Silêncio é melhor que
        // um "atualize" que pode ser falso.
        status = "installed";
      }

      out.push({
        id: Number(n?.id) || 0,
        guid,
        name: typeof n?.name === "string" && n.name ? n.name : guid,
        slug: typeof n?.slug === "string" ? n.slug : undefined,
        conflict: n?.conflict === true,
        version,
        downloadLink,
        sizeBytes: Number(lvc?.content_length) || undefined,
        status,
        installedVersion: instalado?.version,
        installedName: instalado?.name,
        depth,
        usedBy: dependentes.get(guid.toLowerCase())
      });

      if (Array.isArray(n?.dependencies) && n.dependencies.length > 0) {
        anda(n.dependencies, depth + 1);
      }
    }
  };
  anda(raiz, 0);
  return out;
}

export async function findForgeDownloadsForNames(
  entries: { name: string; guid?: string; version?: string; id?: number }[],
  onProgress?: (done: number, total: number) => void,
  cacheRoot?: string
): Promise<Record<string, { downloadLink: string; version?: string; forgeName?: string; guid?: string; author?: string; modId?: number }>> {
  // Quando a lista exportada traz o GUID, o casamento é exato e resolvido em lote —
  // sem adivinhação por nome. Listas antigas (sem GUID) continuam funcionando pelo nome.
  const matches = await matchForgeMods(
    entries.map((e) => ({ folderName: e.name, guid: e.guid, id: e.id })),
    onProgress,
    cacheRoot
  );
  const out: Record<string, { downloadLink: string; version?: string; forgeName?: string; guid?: string; author?: string; modId?: number }> = {};
  const budget = newForgeBudget(entries.length);
  for (const { name, version: versaoPedida } of entries) {
    const info = matches.get(name);
    if (!info) continue;

    const escolhida = escolheVersaoParaRestaurar(info, versaoPedida);
    if (escolhida) {
      out[name] = {
        downloadLink: escolhida.link,
        version: escolhida.version,
        forgeName: info.forgeName,
        guid: info.identifier,
        // Autor e id numérico vão junto: sem eles, o mod restaurado ficava sem
        // autor na lista e com o nome da pasta em vez do nome publicado.
        author: info.forgeAuthor,
        modId: info.modId
      };
      continue;
    }

    // Casou com o mod na Forge, mas a resposta não trouxe o link de download. Em vez de
    // desistir em silêncio (o sintoma era "importa, mostra a diferença e não baixa
    // nada"), busca as versões desse mod diretamente pelo identificador.
    const url = new URL(`${activeSource.apiBase}/mods`);
    url.searchParams.set("filter[guid]", info.identifier);
    url.searchParams.set("per_page", "1");
    url.searchParams.set("include", "versions");
      const json = await forgeFetchJson(url.toString(), budget);
    const versions = json?.data?.[0]?.versions;
    const latest = Array.isArray(versions) ? versions[0] : undefined;
    if (latest?.link) {
      out[name] = {
        downloadLink: latest.link,
        version: latest.version,
        forgeName: info.forgeName,
        guid: info.identifier,
        author: info.forgeAuthor,
        modId: info.modId
      };
    }
  }
  return out;
}

export async function findForgeDownloadForName(
  name: string,
  sptVersion?: string
): Promise<{ found: boolean; downloadLink?: string; version?: string; forgeName?: string }> {
  // Usa o mesmo matcher multi-estratégia da checagem de atualização, pra que
  // restaurar uma modlist ache tanto quanto ela acha.
  const matches = await matchForgeMods([name]);
  const info = matches.get(name);
  if (!info || !info.latestVersionLink) {
    // Fallback: casamento por nome exato com filtro de versão do SPT aplicado.
    const exact = await findForgeModInfo(name, sptVersion);
    if (!exact || !exact.latestVersionLink) return { found: false };
    return { found: true, downloadLink: exact.latestVersionLink, version: exact.latestVersion, forgeName: exact.forgeName };
  }
  return { found: true, downloadLink: info.latestVersionLink, version: info.latestVersion, forgeName: info.forgeName };
}

/**
 * GUID que diz QUAL mod é esta entrada, pra comparar uma com a outra. O do
 * registro é o da página do catálogo e vale pra todas as partes do pacote: por
 * ele, o plugin do UI Fixes e a biblioteca do lado pareciam duas cópias.
 *
 * Client sem GUID no DLL é biblioteca, não é um mod. Mod de servidor sem ele é o
 * do SPT 3 (package.json), e aí o do registro é o que existe.
 */
export function guidDaEntrada(m: { type?: string; guid?: string; dllGuid?: string }): string | undefined {
  return (m.dllGuid ?? (m.type === "client" ? undefined : m.guid))?.toLowerCase();
}

type ModChecado = { name: string; originalName: string; version?: string; guid?: string; dllGuid?: string; type?: string };

/**
 * Mais de uma entrada na mesma página do catálogo: cópia esquecida ou parte do
 * mesmo mod? As duas pedem respostas opostas.
 *
 * - Cópia: o DLL declara o mesmo GUID. A consulta é por GUID, e com duas versões
 *   dele ficava valendo uma só, com o nome da outra: o relato do jsheppard
 *   ("atualizar WTT Armory de 2.0.5 pra 3.0.0" com a 3.0.0 instalada; uma sobra
 *   da 2.0.5 em outra pasta). Pior, atualizar instalava por cima da pasta errada.
 *   Sai da comparação e vai pra uma lista própria, até a pessoa resolver qual fica.
 * - Parte: o DLL declara outro GUID, ou nenhum. É a biblioteca que o mod traz do
 *   lado (Tyfon.UIFixes.Net.dll, do UI Fixes) ou um segundo plugin. Mandar
 *   remover quebraria o mod: só sai da comparação, e o principal responde por ela.
 *
 * Tipos diferentes (metade servidor + metade cliente do mesmo pacote) são
 * legítimos, e cada metade tem o seu principal.
 */
function separarCopias(mods: ModChecado[], guidDaPagina: string): { principais: ModChecado[]; copias: ModChecado[] } {
  const daPagina = guidDaPagina.toLowerCase();
  const guidDe = (m: ModChecado) => guidDaEntrada(m) ?? (m.type === "client" ? undefined : daPagina);
  const comMod = mods.filter(guidDe);
  const candidatos = comMod.length > 0 ? comMod : mods.slice(0, 1); // só a biblioteca: ela responde pelo mod

  // Sem versão não há o que comparar: segue como antes, só pra informar a do catálogo.
  const principais = candidatos.filter((m) => !m.version);
  const copias: ModChecado[] = [];
  const comVersao = candidatos.filter((m) => m.version);
  for (const tipo of new Set(comVersao.map((m) => m.type))) {
    const doTipo = comVersao.filter((m) => m.type === tipo);
    const repetidos = doTipo.filter((m) => doTipo.some((o) => o.originalName !== m.originalName && guidDe(o) === guidDe(m)));
    if (repetidos.length > 0) copias.push(...repetidos);
    else principais.push(doTipo.find((m) => guidDe(m) === daPagina) ?? doTipo[0]);
  }
  return { principais, copias };
}

export async function checkForgeUpdates(
  mods: ModChecado[],
  sptVersion: string,
  onProgress?: (done: number, total: number) => void,
  cacheRoot?: string
): Promise<ForgeUpdateCheckResult> {
  const trimmedVersion = sptVersion.trim();
  if (!trimmedVersion) {
    throw new Error("Enter the SPT version before checking for updates.");
  }

  const pairs: string[] = [];
  const nameByIdentifier = new Map<string, string>();
  const unmatched: string[] = [];
  const skippedByBudget: string[] = [];
  const infoOnly: ForgeUpdateItem[] = [];
  const duplicates: ForgeDuplicate[] = [];
  const porPagina = new Map<string, { latestVersion?: string; mods: ModChecado[] }>();

  // Resolve TODOS os mods de uma vez (poucas requisições em lote), em vez de uma
  // requisição por mod com pausa entre elas — muito mais rápido e com muito mais
  // chance de achar, já que agora tenta slug/nome/derivado/full-text.
  // Busca pelo nome ORIGINAL (da pasta), não pelo apelido que o usuário deu —
  // assim renomear um mod pra exibição nunca quebra o casamento com a Forge.
  // Versão que lemos do próprio mod, pra descartar "atualização" pra versão já instalada.
  const localVersionByName = new Map<string, string>();
  for (const m of mods) if (m.version) localVersionByName.set(m.name, m.version);

  const matches = await matchForgeMods(
    mods.map((m) => ({ folderName: m.originalName, guid: m.guid })),
    onProgress,
    cacheRoot
  );

  const notChecked = (matches as Map<string, ForgeMatch> & { notChecked?: Set<string> }).notChecked;
  for (const mod of mods) {
    const info = matches.get(mod.originalName);
    if (!info) {
      // Distingue quem não foi consultado (orçamento de requisições esgotado) de quem
      // foi procurado e realmente não está na Forge com esse nome.
      if (notChecked?.has(mod.originalName)) skippedByBudget.push(mod.name);
      else unmatched.push(mod.name);
      continue;
    }
    const pagina = porPagina.get(info.identifier) ?? { latestVersion: info.latestVersion, mods: [] };
    pagina.mods.push(mod);
    porPagina.set(info.identifier, pagina);
  }

  for (const [identifier, pagina] of porPagina) {
    const { principais, copias } = separarCopias(pagina.mods, identifier);
    if (copias.length > 0) duplicates.push({ guid: identifier, mods: copias.map((m) => ({ name: m.name, version: m.version })) });
    for (const mod of principais) {
      if (mod.version) {
        // Tem versão local — entra na comparação de verdade contra o Forge.
        pairs.push(`${identifier}:${mod.version}`);
        nameByIdentifier.set(identifier, mod.name);
      } else if (pagina.latestVersion) {
        // Sem versão local pra comparar (ex: mod só de .dll, sem package.json) —
        // mostra a versão mais recente conhecida como informação, sem alegar
        // que é "atualização disponível" já que não sabemos a versão instalada.
        infoOnly.push({ name: mod.name, recommendedVersion: pagina.latestVersion, reason: "no_local_version" });
      } else {
        unmatched.push(mod.name);
      }
    }
  }

  const empty: ForgeUpdateCheckResult = {
    sptVersionUsed: trimmedVersion,
    updates: [],
    blocked: [],
    upToDate: [],
    incompatible: [],
    infoOnly,
    unmatched,
    skippedByBudget,
    duplicates
  };
  if (pairs.length === 0) return empty;

  const nameFor = (guid: string, fallback?: string) => nameByIdentifier.get(guid) || fallback || guid;
  const norm = (v?: string) => (v ?? "").trim().replace(/^v/i, "");

  // Estado que mandamos pra fonte: GUID -> versao. A fonte avalia dependencia contra
  // ESSE estado, e e ele que os passes seguintes ajustam.
  const versaoEnviada = new Map<string, string>();
  for (const par of pairs) {
    const corte = par.lastIndexOf(":");
    versaoEnviada.set(par.slice(0, corte), par.slice(corte + 1));
  }

  /** Uma consulta completa: fatiada por tamanho de URL, com as fatias somadas. */
  const consultarAtualizacoes = async (): Promise<any> => {
    const chaves = [...versaoEnviada].map(([guid, versao]) => `${guid}:${versao}`);
    const soma: any = {
      spt_version: trimmedVersion,
      updates: [],
      blocked_updates: [],
      up_to_date: [],
      incompatible_with_spt: []
    };
    for (const fatia of fatiarPorTamanho(chaves)) {
      const url = `${activeSource.apiBase}/mods/updates?mods=${encodeURIComponent(
        fatia.join(",")
      )}&spt_version=${encodeURIComponent(trimmedVersion)}`;
      let json: any;
      try {
        const res = await forgeFetch(url);
        json = await lerJson(res, activeSource.label);
        if (!res.ok || json?.success === false) {
          throw new Error(json?.message || `${activeSource.label} responded ${res.status}`);
        }
      } catch (err: any) {
        throw new Error(`Couldn't check for updates: ${err.message || err}`);
      }
      const parte = json.data || {};
      if (parte.spt_version) soma.spt_version = parte.spt_version;
      for (const campo of ["updates", "blocked_updates", "up_to_date", "incompatible_with_spt"] as const) {
        if (Array.isArray(parte[campo])) soma[campo].push(...parte[campo]);
      }
    }
    return soma;
  };

  /** Converte um item de `updates`, ou devolve null se não é atualização de verdade. */
  const paraItem = (u: any, encadeada: boolean): ForgeUpdateItem | null => {
    const name = nameFor(u.current_version?.guid, u.current_version?.name);
    const recomendada = norm(u.recommended_version?.version);
    // A Forge às vezes devolve como "atualização" uma versão igual à instalada (por
    // exemplo, o mesmo número publicado para outra versão do SPT). Anunciar
    // "v1.2.6 disponível" pra quem já está na v1.2.6 é ruído.
    if (recomendada) {
      // Compara com a versão da Forge E com a que lemos localmente. A Forge às vezes
      // está desatualizada sobre o que você tem instalado (MakeMedsGreatAgain: ela diz
      // que você está na 1.2.5 e recomenda a 1.2.6, mas a DLL local já é 1.2.6), e
      // anunciar atualização pra versão que a pessoa já tem é ruído.
      const local = localVersionByName.get(name);
      if (local && recomendada === norm(local)) return null;
      if (recomendada === norm(u.current_version?.version)) return null;
    }
    return {
      name,
      currentVersion: u.current_version?.version,
      recommendedVersion: u.recommended_version?.version,
      downloadLink: u.recommended_version?.link,
      // Identificador da Forge, pra que atualizar pelo app grave o mesmo GUID e as
      // próximas checagens desse mod não voltem a depender de casamento por nome.
      guid: u.current_version?.guid,
      reason: encadeada ? "unblocked_after_update" : u.update_reason,
      modId: numeroOuNada(u.current_version?.mod_id)
    };
  };

  const primeiro = await consultarAtualizacoes();
  const updates: ForgeUpdateItem[] = [];
  const vistos = new Set<string>();
  const registra = (u: any, encadeada: boolean): boolean => {
    const item = paraItem(u, encadeada);
    if (!item) return false;
    const chave = item.guid ?? item.name;
    if (vistos.has(chave)) return false;
    vistos.add(chave);
    updates.push(item);
    return true;
  };
  for (const u of primeiro.updates ?? []) registra(u, false);

  // `chain_dependency_conflict` é avaliado contra o estado ATUAL, e isso trava em par:
  // A só aceita a versão nova de B, B só aceita a nova de A, e os dois voltam como
  // "bloqueado" mesmo existindo atualização pros dois. É o relato do hognus: um monte
  // de mod que se recusa a atualizar porque a dependência também tem atualização.
  //
  // Conserto: aplica as versões recomendadas ao estado e pergunta de novo. Quem
  // destrava vira atualização de verdade, com link, e entra na lista DEPOIS de quem
  // precisa ser instalado antes — a ordem da lista é a ordem de instalação.
  let bloqueados: any[] = primeiro.blocked_updates ?? [];
  for (let passe = 0; passe < 3 && bloqueados.length > 0 && updates.length > 0; passe++) {
    let mudou = false;
    for (const u of updates) {
      if (!u.guid || !u.recommendedVersion) continue;
      if (versaoEnviada.get(u.guid) === u.recommendedVersion) continue;
      versaoEnviada.set(u.guid, u.recommendedVersion);
      mudou = true;
    }
    if (!mudou) break;
    const rodada = await consultarAtualizacoes();
    let novos = 0;
    for (const u of rodada.updates ?? []) if (registra(u, true)) novos++;
    bloqueados = rodada.blocked_updates ?? [];
    if (novos === 0) break;
  }

  return {
    sptVersionUsed: primeiro.spt_version || trimmedVersion,
    updates,
    blocked: bloqueados.map((b: any) => ({
      name: nameFor(b.current_version?.guid, b.current_version?.name),
      currentVersion: b.current_version?.version,
      recommendedVersion: b.latest_version?.version,
      // Sem link: a fonte não oferece download de update bloqueado. O
      // "Atualizar mesmo assim" busca o link na lista de versões do mod.
      guid: b.current_version?.guid,
      reason: b.block_reason,
      modId: numeroOuNada(b.current_version?.mod_id),
      blockingMods: paraBloqueadores(b.blocking_mods, (g, n) => nameFor(g ?? "", n))
    })),
    upToDate: (primeiro.up_to_date || []).map((u: any) => ({
      name: nameFor(u.guid, u.name),
      currentVersion: u.version,
      reason: "up_to_date"
    })),
    incompatible: await comFaixaDeclarada(
      (primeiro.incompatible_with_spt || []).map((i: any) => ({
        name: nameFor(i.guid, i.name),
        currentVersion: i.version,
        reason: i.reason,
        modId: numeroOuNada(i.mod_id)
      })),
      primeiro.spt_version || trimmedVersion
    ),
    infoOnly,
    unmatched,
    skippedByBudget,
    duplicates
  };
}

/* ==========================================================================
 * Busca/navegação de mods no catálogo da Forge + instalação em um clique.
 * Diferente do checkForgeUpdates acima (que compara mods JÁ instalados),
 * essa parte deixa o usuário descobrir mods novos direto no app, sem abrir
 * o navegador.
 * ========================================================================== */

export interface ForgeCatalogVersion {
  id: number;
  version: string;
  sptConstraint?: string;
  link: string;
  downloads: number;
  contentLength?: number;
  /** Compatibilidade com a versão do SPT da instância. Vem sempre, filtro ligado ou não. */
  compatibility?: "compatible" | "incompatible" | "unknown";
}

/**
 * Quais mods do catálogo já estão instalados, e em que versão.
 *
 * A ligação pasta -> id da fonte já existe em dois lugares, e os dois são usados
 * porque cobrem casos diferentes: o cache de casamento resolve quem foi achado
 * numa checagem de atualização, e o forgeGuid do registro resolve quem foi
 * instalado pelo próprio browse (que nem precisa de checagem pra saber a origem).
 */
export function installedForgeIds(sptPath: string, serverRoot?: string): Map<string, string | undefined> {
  const porId = new Map<string, string | undefined>();
  const registro = loadRegistry(sptPath);
  const versaoPorPasta = new Map(registro.map((e) => [e.id, e.forgeVersion]));

  // O DISCO manda. As duas fontes abaixo (cache de casamento e registro) são
  // anotações do app e ficam para trás quando a pasta some — seja porque uma
  // remoção antiga não as limpou, seja porque o usuário apagou a pasta na mão.
  // Sem esta conferência, o catálogo dizia "Reinstalar" pra mod que não existe
  // mais, e a única saída era editar o .spt-mod-manager-forge-match.json.
  //
  // Procura nas quatro pastas possíveis, porque um mod desabilitado continua
  // instalado: cliente e servidor, habilitado e desabilitado.
  const raizServidor = serverRoot ?? sptPath;
  const existeNoDisco = (pasta: string): boolean => {
    if (!pasta) return false;
    for (const tipo of ["server", "client"] as const) {
      for (const habilitado of [true, false]) {
        if (fs.existsSync(resolveModPath(sptPath, raizServidor, { id: pasta, type: tipo, enabled: habilitado }))) {
          return true;
        }
      }
    }
    return false;
  };

  // Uma pasta é conferida uma vez só: numa instância grande isso é a diferença
  // entre algumas dezenas de statSync e algumas centenas.
  const cacheExistencia = new Map<string, boolean>();
  const temPasta = (pasta: string): boolean => {
    const guardado = cacheExistencia.get(pasta);
    if (guardado !== undefined) return guardado;
    const r = existeNoDisco(pasta);
    cacheExistencia.set(pasta, r);
    return r;
  };

  const cache = loadForgeMatchCache(sptPath);
  for (const [folderName, entry] of Object.entries(cache)) {
    const id = cachedIdFor(entry, activeSource.key);
    if (id && temPasta(folderName)) porId.set(id, versaoPorPasta.get(folderName));
  }

  for (const entrada of registro) {
    if (entrada.forgeId && entrada.forgeSourceKey === activeSource.key && temPasta(entrada.id)) {
      porId.set(String(entrada.forgeId), entrada.forgeVersion);
    }
  }
  return porId;
}

export interface ForgeCatalogMod {
  id: number;
  guid: string;
  name: string;
  slug: string;
  teaser?: string;
  thumbnail?: string;
  downloads: number;
  author?: string;
  category?: string;
  fikaCompatible?: boolean;
  detailUrl?: string;
  versions: ForgeCatalogVersion[];
  /** Versão mais nova compatível com a instância, quando a busca foi filtrada por versão do SPT. */
  compatibleVersionId?: number;
  /** Já está instalado nesta instância? A versão pode faltar mesmo estando instalado. */
  installed?: boolean;
  installedVersion?: string;
}

export interface ForgeSearchResult {
  mods: ForgeCatalogMod[];
  page: number;
  lastPage: number;
  total: number;
}

export interface ForgeCategory {
  id: number;
  title: string;
  slug: string;
}

function mapCatalogMod(m: any): ForgeCatalogMod {
  return {
    id: m.id,
    guid: m.guid,
    name: m.name,
    slug: m.slug,
    teaser: m.teaser || undefined,
    thumbnail: m.thumbnail || undefined,
    downloads: m.downloads ?? 0,
    author: m.owner?.name,
    category: m.category?.name,
    fikaCompatible: typeof m.fika_compatibility === "boolean" ? m.fika_compatibility : undefined,
    detailUrl: m.detail_url,
    versions: Array.isArray(m.versions)
      ? m.versions.map((v: any) => ({
          id: v.id,
          version: v.version,
          sptConstraint: v.spt_version_constraint || undefined,
          link: v.link,
          downloads: v.downloads ?? 0,
          contentLength: v.content_length ?? undefined
        }))
      : []
  };
}

// Busca paginada no catálogo da Forge. `query` usa a busca full-text deles
// (Meilisearch, nome/slug/descrição); `sptVersionConstraint` é opcional e
// filtra por compatibilidade (a própria Forge avisa que isso filtra o MOD,
// não necessariamente cada versão individual — por isso ainda mostramos a
// lista de versões recentes de cada mod pro usuário escolher).
/**
 * Ordenações que a fonte aceita. O prefixo "-" inverte o sentido.
 *
 * A lista é fechada de propósito: o valor vai direto pro parâmetro `sort` da
 * API, e aceitar texto livre do renderer seria deixar a query aberta pra
 * qualquer coisa.
 */
export const FORGE_SORTS = ["-downloads", "-updated_at", "-created_at", "name"] as const;
export type ForgeSort = (typeof FORGE_SORTS)[number];

export async function searchForgeMods(params: {
  query?: string;
  categorySlug?: string;
  /** Ordenação. Sem valor, a fonte usa a ordem padrão dela. */
  sort?: ForgeSort;
  /** Filtra a busca por versão do SPT. Só quando o usuário pede "só compatíveis". */
  sptVersionConstraint?: string;
  /**
   * Versão da instância, usada só pra MARCAR cada versão de mod como compatível
   * ou não. Vem separada do filtro de propósito: com o filtro desligado a lista
   * mostra tudo, e sem a marcação não dava pra saber o que servia — era esse o
   * buraco que fazia parecer que faltava um seletor de várias versões.
   */
  markVersion?: string;
  page?: number;
  perPage?: number;
  /** Só mods marcados como compatíveis com o Fika (multiplayer). Filtro do servidor. */
  fikaOnly?: boolean;
  /** Raiz da instância, pra marcar o que já está instalado. Sem ela, nada é marcado. */
  sptPath?: string;
  /** Raiz do servidor, quando a instalação é dividida. A marcação confere as
   *  pastas no disco, e num split as de servidor ficam noutra raiz. */
  serverRoot?: string;
}): Promise<ForgeSearchResult> {
  const url = new URL(`${activeSource.apiBase}/mods`);
  url.searchParams.set("include", "category,versions");
  // Só passa adiante o que está na lista fechada: o valor chega do renderer e
  // vai direto pro parâmetro da API.
  // Só passa adiante o que está na lista fechada. Antes havia uma segunda linha
  // logo abaixo que gravava params.sort de novo SEM conferir, desfazendo a
  // checagem: qualquer texto vindo do renderer ia parar no parâmetro da API.
  const ordem = params.sort && (FORGE_SORTS as readonly string[]).includes(params.sort) ? params.sort : "-downloads";
  url.searchParams.set("sort", ordem);
  url.searchParams.set("page", String(params.page || 1));
  url.searchParams.set("per_page", String(params.perPage || 24));
  if (params.query) url.searchParams.set("query", params.query);
  if (params.categorySlug) url.searchParams.set("filter[category_slug]", params.categorySlug);
  if (params.sptVersionConstraint) url.searchParams.set("filter[spt_version]", params.sptVersionConstraint);
  // Conferido na API: filter[fika_compatibility]=true devolve só os marcados
  // (576 de 1979 em out/2026), então o filtro é do servidor e a paginação fica certa.
  if (params.fikaOnly === true) url.searchParams.set("filter[fika_compatibility]", "true");

  const res = await forgeFetch(url.toString());
  const json: any = await lerJson(res, activeSource.label);
  if (!res.ok || json?.success === false) {
    throw new Error(json?.message || `${activeSource.label} responded ${res.status}`);
  }

  // O filtro da Forge é por MOD, não por versão: ela devolve todo mod que tenha
  // ALGUMA versão compatível, e a lista de versões vem inteira, com a mais nova
  // primeiro. Sem o passo abaixo, quem marcou "só compatíveis com 4.0.13" via a
  // linha marcada como ~4.1.0 e instalava justamente a versão incompatível —
  // parecia que o filtro não funcionava, quando na verdade era a seleção padrão
  // que ignorava ele.
  const mods: ForgeCatalogMod[] = (json.data || []).map(mapCatalogMod);

  const versaoInstancia = params.markVersion ?? params.sptVersionConstraint;
  if (versaoInstancia) {
    for (const mod of mods) {
      for (const v of mod.versions) {
        v.compatibility = checkSptCompatibility(v.sptConstraint, versaoInstancia);
      }
    }
  }

  if (params.sptPath) {
    const instalados = installedForgeIds(params.sptPath, params.serverRoot);
    for (const mod of mods) {
      const chave = String(mod.id);
      if (!instalados.has(chave)) continue;
      mod.installed = true;
      mod.installedVersion = instalados.get(chave);
    }
  }

  if (versaoInstancia) {
    for (const mod of mods) {
      mod.compatibleVersionId = mod.versions.find((v) => v.compatibility === "compatible")?.id;
    }
  }

  return {
    mods,
    page: json.meta?.current_page ?? 1,
    lastPage: json.meta?.last_page ?? 1,
    total: json.meta?.total ?? (json.data || []).length
  };
}

export async function getForgeCategories(): Promise<ForgeCategory[]> {
  const url = `${activeSource.apiBase}/mod-categories?per_page=100&fields=id,title,slug`;
  try {
    const res = await forgeFetch(url);
    if (!res.ok) return [];
    const json: any = await lerJson(res, activeSource.label);
    return (json?.data || []).map((c: any) => ({ id: c.id, title: c.title, slug: c.slug }));
  } catch {
    return [];
  }
}

export interface ModChangelogEntry {
  version: string;
  publishedAt?: string;
  /** HTML cru da fonte. O renderer converte com whitelist, nunca injeta direto. */
  html: string;
}

export interface ModChangelog {
  entries: ModChangelogEntry[];
  /** Versões no intervalo que ficaram de fora pelo limite (ver na página do mod). */
  olderCount: number;
}

/** Máximo de versões mostradas de uma vez: pular 30 versões não cabe num painel. */
export const CHANGELOG_MAX = 10;

/**
 * Escolhe, da lista de versões da fonte, as que a pessoa vai ganhar ao atualizar:
 * mais nova que a instalada e até a recomendada (inclusive), da mais nova pra
 * mais velha. Sem versão instalada conhecida, mostra só a recomendada: listar o
 * histórico inteiro não diria nada sobre o que muda pra ela.
 */
export function selecionaVersoesChangelog(
  versoes: { version?: unknown; description?: unknown; published_at?: unknown }[],
  atual: string | undefined,
  alvo: string | undefined,
  max = CHANGELOG_MAX
): ModChangelog {
  const validas = versoes
    .filter((v): v is { version: string; description?: unknown; published_at?: unknown } => typeof v.version === "string" && v.version.trim() !== "")
    .map((v) => ({
      version: v.version.trim(),
      publishedAt: typeof v.published_at === "string" ? v.published_at : undefined,
      html: typeof v.description === "string" ? v.description : ""
    }));

  let escolhidas = validas.filter((v) => {
    if (alvo && compareVersions(v.version, alvo) > 0) return false;
    if (atual) return compareVersions(v.version, atual) > 0;
    return alvo ? compareVersions(v.version, alvo) === 0 : false;
  });
  // A fonte já manda em ordem, mas não custa garantir: a mais nova em cima.
  escolhidas.sort((a, b) => compareVersions(b.version, a.version));
  // Mesma versão publicada duas vezes (reupload) aparece uma vez só.
  const vistas = new Set<string>();
  escolhidas = escolhidas.filter((v) => (vistas.has(v.version) ? false : (vistas.add(v.version), true)));

  return { entries: escolhidas.slice(0, max), olderCount: Math.max(0, escolhidas.length - max) };
}

export async function fetchModChangelog(modId: number, atual?: string, alvo?: string): Promise<ModChangelog> {
  if (!Number.isInteger(modId) || modId <= 0) throw new Error("Invalid mod id.");
  // 50 por página cobre o intervalo de quase todo mundo; se a versão instalada
  // for mais velha que isso, o resto conta como "mais versões na página do mod".
  const url = `${activeSource.apiBase}/mod/${modId}/versions?sort=-version&per_page=50&fields=version,description,published_at`;
  const res = await forgeFetch(url);
  if (!res.ok) throw new Error(`${activeSource.label} returned ${res.status} for the changelog.`);
  const json: any = await lerJson(res, activeSource.label);
  const lista = Array.isArray(json?.data) ? json.data : [];
  const resultado = selecionaVersoesChangelog(lista, atual, alvo);
  // Página cheia e a versão mais velha dela ainda é mais nova que a instalada:
  // tem mais coisa depois, mesmo que não dê pra contar.
  const ultima = lista[lista.length - 1]?.version;
  const temMais = (json?.meta?.last_page ?? 1) > 1 && atual && typeof ultima === "string" && compareVersions(ultima, atual) > 0;
  if (temMais && resultado.olderCount === 0) resultado.olderCount = 1;
  return resultado;
}

// Baixa o arquivo de uma versão de mod da Forge pra uma pasta temporária e
// reaproveita installModFromArchive (mesmo caminho de instalação usado pra
// arquivos escolhidos manualmente). O nome/extensão do arquivo é resolvido
// pelo Content-Disposition quando presente; senão, pela URL; senão, assume
// .zip (formato mais comum na Forge).
export type ForgeDownloadTask = QueueTask & { readonly fromCache: boolean; readonly restarted: boolean };

/**
 * Prepara o download + instalação de uma versão da fonte como tarefa da fila.
 *
 * download() pode ser chamada de novo depois de uma pausa: continua do byte onde
 * parou pedindo "Range" ao servidor. Servidor que não aceita (responde 200 em vez
 * de 206) faz o download recomeçar do zero, e a tarefa marca `restarted` pra
 * fila avisar.
 */
export function criarTarefaDeDownload(
  clientRoot: string,
  serverRoot: string,
  downloadLink: string,
  suggestedName: string,
  forgeInfo?: ForgeInstallInfo,
  /** Instalação própria (addons): recebe o arquivo baixado no lugar do instalador de mod. */
  instalarArquivo?: (archivePath: string) => Promise<InstallResult>
): ForgeDownloadTask {
  const cache = cacheDownloads?.enabled ? cacheDownloads : null;
  const versao = forgeInfo?.version;
  // O nome do arquivo baixado vira nome de pasta quando o zip traz DLL solta, por
  // isso ele é o nome do mod e não um nome temporário (antes a pasta do mod
  // nascia como ".tmp-forge-download-<data>-Nome" dentro do BepInEx/plugins).
  const safeName = suggestedName.replace(/[^a-z0-9._-]/gi, "_").replace(/^[._]+/, "").slice(0, 60) || "forge-mod";

  let fromCache = false;
  let restarted = false;
  let baixado = false;
  let iniciado = false;
  let emUso = false;
  let liberado = false;
  let noSlot = false; // baixando direto pra pasta do cache
  let commitado = false;
  let pastaTemp: string | undefined;
  let arquivoFinal: string | undefined;
  let arquivoParcial: string | undefined;
  let recebido = 0;
  let total = 0;

  const liberar = () => {
    if (emUso && !liberado && cache && versao) {
      liberado = true;
      cache.release(downloadLink, versao);
    }
  };
  const apagaTemp = () => {
    if (!pastaTemp) return;
    try {
      fs.rmSync(pastaTemp, { recursive: true, force: true });
    } catch {
      // best-effort: não trava a instalação por causa da limpeza do tmp
    }
    pastaTemp = undefined;
  };

  async function download(signal: AbortSignal, onProgress: (received: number, total: number) => void) {
    if (baixado) return;
    if (!iniciado) {
      // A pasta pode ter sumido desde que foi escolhida: trocar o SPT de lugar por
      // fora do app é coisa que qualquer um faz eventualmente.
      if (!fs.existsSync(clientRoot)) {
        throw new QueueError(
          `The instance folder no longer exists: ${clientRoot}. Pick the instance again under "Change instance".`
        );
      }
      // Já baixado antes, mesmo link e mesma versão: instala direto do disco.
      let guardado: string | undefined;
      try {
        guardado = cache?.lookup(downloadLink, versao);
      } catch {
        guardado = undefined;
      }
      if (cache && guardado && versao) {
        cache.acquire(downloadLink, versao);
        emUso = true;
        fromCache = true;
        arquivoFinal = guardado;
        const tamanho = fs.statSync(guardado).size;
        recebido = total = tamanho;
        baixado = true;
        iniciado = true;
        onProgress(tamanho, tamanho);
        return;
      }
    }

    // Continuação: o que já está no disco manda, não o contador em memória.
    const continuando = iniciado && !!arquivoParcial && fs.existsSync(arquivoParcial);
    if (continuando) recebido = fs.statSync(arquivoParcial!).size;
    const headers: Record<string, string> = continuando && recebido > 0 ? { Range: `bytes=${recebido}-` } : {};

    const res = await httpFetch(downloadLink, { signal, headers });
    if (!res.ok) {
      // 416: o pedaço guardado já é o arquivo inteiro (ou o servidor mudou o arquivo). Recomeça.
      if (res.status === 416 && continuando) {
        fs.rmSync(arquivoParcial!, { force: true });
        recebido = 0;
        restarted = true;
        return download(signal, onProgress);
      }
      throw new QueueError(`Couldn't download the mod from Forge (HTTP ${res.status}).`);
    }

    let anexar = false;
    if (continuando && recebido > 0) {
      const faixa = /bytes\s+(\d+)-\d+\/(\d+|\*)/i.exec(res.headers.get("content-range") ?? "");
      if (res.status === 206 && faixa && Number(faixa[1]) === recebido) {
        anexar = true;
        total = faixa[2] !== "*" ? Number(faixa[2]) : recebido + Number(res.headers.get("content-length") || 0);
      } else {
        // Servidor ignorou o Range e mandou o arquivo inteiro de novo.
        restarted = true;
        recebido = 0;
      }
    }
    if (!anexar) total = Number(res.headers.get("content-length") || 0);
    // Resposta comprimida em trânsito (gzip/br): o content-length é do tamanho
    // comprimido e o corpo chega descomprimido, então a conferência de "baixou
    // tudo?" lá embaixo acusaria download incompleto num arquivo perfeito.
    const codificacao = (res.headers.get("content-encoding") ?? "").trim().toLowerCase();
    if (!anexar && codificacao && codificacao !== "identity") total = 0;

    if (!iniciado) {
      iniciado = true;
      let ext = ".zip";
      const disposition = res.headers.get("content-disposition");
      const dispositionMatch = disposition && /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
      const dispositionName = dispositionMatch ? decodeURIComponent(dispositionMatch[1]) : undefined;
      const nameToInspect = dispositionName || new URL(downloadLink).pathname;
      const inferredExt = path.extname(nameToInspect).toLowerCase();
      if (inferredExt === ".zip" || inferredExt === ".7z" || inferredExt === ".rar") ext = inferredExt;

      // Direto pra pasta do cache quando dá; senão, temporário na pasta do SPT como antes.
      let pastaDestino: string | undefined;
      try {
        pastaDestino = cache?.slotFor(downloadLink, versao, total);
      } catch {
        pastaDestino = undefined;
      }
      if (cache && pastaDestino && versao) {
        cache.acquire(downloadLink, versao);
        emUso = true;
        noSlot = true;
      } else {
        pastaDestino = undefined;
        pastaTemp = path.join(clientRoot, `.tmp-forge-download-${Date.now()}`);
        fs.mkdirSync(pastaTemp, { recursive: true });
      }
      arquivoFinal = path.join(pastaDestino ?? pastaTemp!, `${safeName}${ext}`);
      arquivoParcial = `${arquivoFinal}.partial`;
    }

    // Grava em streaming DIRETO NO DISCO, pedaço a pedaço. Nunca segura o arquivo
    // inteiro na memória: mods de conteúdo passam facilmente de 1 GB.
    const reader = res.body?.getReader();
    if (!reader) throw new QueueError("Failed to download/install from Forge: empty response.");
    const fileHandle = fs.createWriteStream(arquivoParcial!, { flags: anexar ? "a" : "w" });
    // Stream de escrita reporta falha por EVENTO, não pela exceção do write().
    // Sem um ouvinte, um 'error' no Node vira exceção global, e no Electron isso
    // é a caixa cinza que derruba o app inteiro por causa de um download.
    let erroDeEscrita: Error | undefined;
    fileHandle.on("error", (err: Error) => {
      erroDeEscrita = err;
    });

    try {
      onProgress(recebido, total);
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (erroDeEscrita) throw erroDeEscrita;
        if (!fileHandle.write(Buffer.from(value))) {
          // Espera drenar OU o erro chegar: sem a segunda saída, um disco cheio
          // no meio do download deixaria a promessa pendurada pra sempre.
          await new Promise<void>((resolve, reject) => {
            fileHandle.once("drain", () => resolve());
            fileHandle.once("error", (err: Error) => reject(err));
          });
        }
        recebido += value.byteLength;
        onProgress(recebido, total);
      }
    } finally {
      await new Promise<void>((resolve) => {
        // Fecha sem propagar: o erro real já foi capturado acima.
        fileHandle.end(() => resolve());
      });
      try {
        await reader.cancel();
      } catch {
        // já fechado
      }
    }
    if (erroDeEscrita) throw erroDeEscrita;
    // Conexão que caiu no meio às vezes termina "sem erro": sem esta conferência
    // o arquivo cortado iria pra instalação (e pro cache).
    if (total > 0 && recebido !== total) {
      throw new Error(`download incomplete (${recebido} of ${total} bytes)`);
    }
    fs.renameSync(arquivoParcial!, arquivoFinal!);
    baixado = true;
  }

  async function install(): Promise<InstallResult & { fromCache?: boolean }> {
    try {
      if (!baixado || !arquivoFinal) return { success: false, message: "Failed to download/install from Forge: nothing was downloaded." };
      const result = instalarArquivo
        ? await instalarArquivo(arquivoFinal)
        : await instalador(clientRoot, serverRoot, arquivoFinal, suggestedName, forgeInfo);
      const instalou = result.success || !!result.needsConfirmation;
      if (cache && versao) {
        if (fromCache) {
          // Arquivo que não instala não fica sendo reaproveitado.
          if (!instalou) cache.discard(downloadLink, versao);
        } else if (noSlot) {
          if (instalou) {
            cache.commit(downloadLink, versao, arquivoFinal, suggestedName);
            commitado = true;
          } else {
            cache.discard(downloadLink, versao);
          }
        }
      }
      return fromCache ? { ...result, fromCache: true } : result;
    } catch (err: any) {
      if (cache && versao && noSlot && !commitado) cache.discard(downloadLink, versao);
      return { success: false, message: `Failed to download/install from Forge: ${err?.message || err}` };
    } finally {
      liberar();
      apagaTemp();
    }
  }

  function discard() {
    // Cancelado ou falhou baixando: o pedaço não fica nem no cache nem no SPT.
    if (cache && versao && noSlot && !commitado) {
      try {
        cache.discard(downloadLink, versao);
      } catch {
        // best-effort
      }
    }
    liberar();
    apagaTemp();
  }

  return {
    download,
    install,
    discard,
    get fromCache() {
      return fromCache;
    },
    get restarted() {
      return restarted;
    }
  };
}

/**
 * Sobras de download interrompido (app fechado com algo pausado ou baixando)
 * na pasta do SPT. Ao abrir o app não existe download em andamento, então tudo
 * que tiver esse nome é sobra.
 */
export function limparDownloadsInterrompidos(clientRoot: string): number {
  let removidos = 0;
  try {
    for (const nome of fs.readdirSync(clientRoot)) {
      if (!nome.startsWith(".tmp-forge-download-")) continue;
      try {
        fs.rmSync(path.join(clientRoot, nome), { recursive: true, force: true });
        removidos++;
      } catch {
        // em uso por outro programa: fica pra próxima
      }
    }
  } catch {
    // pasta sumiu: nada a limpar
  }
  return removidos;
}

/**
 * Baixa e instala direto, sem passar pela fila. A interface usa a fila; isto
 * fica pros testes e pra quem precisar de uma instalação avulsa.
 */
export async function installForgeModVersion(
  clientRoot: string,
  serverRoot: string,
  downloadLink: string,
  suggestedName: string,
  onProgress?: (receivedBytes: number, totalBytes: number, fromCache?: boolean) => void,
  forgeInfo?: ForgeInstallInfo
): Promise<InstallResult & { fromCache?: boolean }> {
  const tarefa = criarTarefaDeDownload(clientRoot, serverRoot, downloadLink, suggestedName, forgeInfo);
  try {
    await tarefa.download(new AbortController().signal, (r, t) => onProgress?.(r, t, tarefa.fromCache));
  } catch (err: any) {
    tarefa.discard();
    return {
      success: false,
      message: err instanceof QueueError ? err.message : `Failed to download/install from Forge: ${err?.message || err}`
    };
  }
  return tarefa.install();
}

/* --------------------------------------------------------------------------
 * Instalador: por padrão roda aqui mesmo (testes). No app, o main troca por um
 * que roda num processo separado, pra extração e cópia de mod grande não
 * travarem a janela.
 * ------------------------------------------------------------------------ */
export type InstaladorDeArquivo = (
  clientRoot: string,
  serverRoot: string,
  archivePath: string,
  preferredDisplayName?: string,
  forgeInfo?: ForgeInstallInfo
) => Promise<InstallResult>;

let instalador: InstaladorDeArquivo = installModFromArchive;

export function configureInstaller(fn: InstaladorDeArquivo | null) {
  instalador = fn ?? installModFromArchive;
}

/* --------------------------------------------------------------------------
 * Cache de downloads: configurado pelo main (que sabe onde fica a pasta de
 * dados do app e qual limite a pessoa escolheu).
 * ------------------------------------------------------------------------ */
let cacheDownloads: DownloadCache | null = null;

export function configureDownloadCache(dir: string, limitBytes: number) {
  try {
    cacheDownloads = new DownloadCache(dir, limitBytes);
  } catch {
    cacheDownloads = null;
  }
}

export function getDownloadCache(): DownloadCache | null {
  return cacheDownloads;
}

/* ==========================================================================
 * Checagem de atualização do próprio Mod Manager (via releases do GitHub).
 *
 * Deliberadamente só NOTIFICA — nunca baixa nem instala nada sozinho. Um app
 * que se auto-atualiza é uma classe de risco bem diferente (e a comunidade do
 * SPT, com razão, desconfia de manager que mexe em coisa sozinho). Aqui a
 * gente só avisa que existe versão nova e abre a página do release no
 * navegador se a pessoa quiser.
 * ========================================================================== */

const GITHUB_RELEASES_API = "https://api.github.com/repos/Nevek20/SPT_Mod_Manager/releases/latest";

// A versão vem da API de releases do GitHub (é lá que o número é publicado), mas o
// link que a gente mostra é o da Forge — é de lá que o pessoal do SPT baixa de verdade.

export interface AppUpdateInfo {
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion?: string;
  downloadPageUrl?: string; // página da Forge — onde a pessoa efetivamente baixa
  releaseUrl?: string; // página do release no GitHub (changelog/código), como link secundário
  releaseName?: string;
}

// Compara duas versões semver numericamente ("0.10.0" > "0.9.0", que a comparação
// de string erraria). Ignora um "v" na frente, que é comum em tag do git.
function compareVersions(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, "")
      .split(".")
      .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export async function checkAppUpdate(currentVersion: string): Promise<AppUpdateInfo> {
  try {
    const res = await httpFetch(GITHUB_RELEASES_API, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "SPT-Mod-Manager" }
    });
    // Falha de rede, rate limit (a API pública do GitHub limita por IP) ou repo sem
    // release ainda: não é erro pro usuário, só não dá pra saber agora. Melhor ficar
    // quieto do que mostrar alarme falso.
    if (!res.ok) return { updateAvailable: false, currentVersion };
    const json: any = await lerJson(res, "GitHub");
    const latestVersion: string | undefined = json?.tag_name;
    if (!latestVersion) return { updateAvailable: false, currentVersion };

    return {
      updateAvailable: compareVersions(latestVersion, currentVersion) > 0,
      currentVersion,
      latestVersion: latestVersion.replace(/^v/i, ""),
      // Botão principal vai pra página do mod na fonte ativa, que é de onde o
      // pessoal do SPT baixa de verdade. Ficou apontando pro GitHub enquanto
      // nenhuma fonte aceitava publicação; a Forge voltou a aceitar, então volta
      // ao normal. O link do changelog continua indo pro GitHub, que é o
      // caminho de quem prefere não depender de site nenhum.
      //
      // Cai no GitHub quando a fonte ativa não tem página do mod — nem toda
      // fonte hospeda este app.
      downloadPageUrl: activeSource.modManagerPage ?? json?.html_url,
      releaseUrl: json?.html_url,
      releaseName: json?.name || undefined
    };
  } catch {
    return { updateAvailable: false, currentVersion };
  }
}
/* --------------------------------------------------------------------------
 * Addons do catálogo (ver electron/addons.ts pra instalação).
 * ------------------------------------------------------------------------ */
export interface CatalogAddonVersion {
  id: number;
  version: string;
  link: string;
  /** Faixa de versão do mod-pai que esta versão do addon aceita. */
  constraint?: string;
  size?: number;
  /** Serve na versão instalada do mod-pai? undefined = não dá pra saber (pai sem versão, addon desligado do pai, faixa ilegível). */
  fits?: boolean;
}

export interface CatalogAddon {
  id: number;
  name: string;
  teaser?: string;
  thumbnail?: string;
  detailUrl?: string;
  modId: number;
  /** Desligado do pai pelo autor: não depende mais de uma versão dele. */
  detached: boolean;
  downloads?: number;
  author?: string;
  versions: CatalogAddonVersion[];
  /** Versão sugerida: a mais nova que aceita o pai instalado (ou a mais nova, se não dá pra saber). */
  recommended?: CatalogAddonVersion;
  /** false = nenhuma versão aceita o pai instalado; undefined = não dá pra saber. */
  fitsParent?: boolean;
}

function lerAddon(a: any): CatalogAddon | null {
  const id = Number(a?.id);
  const modId = Number(a?.mod_id);
  if (!Number.isInteger(id) || !Number.isInteger(modId) || typeof a?.name !== "string") return null;
  const versions: CatalogAddonVersion[] = (Array.isArray(a.versions) ? a.versions : [])
    .filter((v: any) => typeof v?.version === "string" && typeof v?.link === "string" && v.link)
    .map((v: any) => ({
      id: Number(v.id),
      version: v.version,
      link: v.link,
      constraint: typeof v.mod_version_constraint === "string" && v.mod_version_constraint.trim() ? v.mod_version_constraint.trim() : undefined,
      size: Number.isFinite(Number(v.content_length)) ? Number(v.content_length) : undefined
    }));
  // Mais nova primeiro: é a ordem do seletor de versão, igual ao de mods.
  versions.sort((x, y) => compareVersionsLoose(y.version, x.version));
  return {
    id,
    name: a.name,
    teaser: typeof a.teaser === "string" ? a.teaser : undefined,
    thumbnail: typeof a.thumbnail === "string" ? a.thumbnail : undefined,
    detailUrl: typeof a.detail_url === "string" ? a.detail_url : undefined,
    modId,
    detached: !!a.is_detached,
    downloads: Number.isFinite(Number(a.downloads)) ? Number(a.downloads) : undefined,
    author: typeof a.owner?.name === "string" ? a.owner.name : undefined,
    versions
  };
}

/** Marca em cada versão se ela serve na versão instalada do pai. Exportado pra teste. */
export function anotarVersoesAddon(addon: CatalogAddon, versaoPai?: string): CatalogAddon {
  if (addon.detached || !versaoPai) return addon;
  return {
    ...addon,
    versions: addon.versions.map((v) => {
      if (!v.constraint) return { ...v, fits: true };
      const r = satisfaz(v.constraint, versaoPai);
      return r === null ? v : { ...v, fits: r };
    })
  };
}

/** Escolhe a versão do addon pra versão instalada do pai. Exportado pra teste. */
export function escolherVersaoAddon(addon: CatalogAddon, versaoPai?: string): Pick<CatalogAddon, "recommended" | "fitsParent"> {
  // A fonte devolve as versões da mais nova pra mais velha; não confiamos nisso.
  const ordenadas = [...addon.versions].sort((a, b) => compareVersionsLoose(b.version, a.version));
  if (ordenadas.length === 0) return {};
  if (addon.detached || !versaoPai) return { recommended: ordenadas[0] };
  let algumaLegivel = false;
  for (const v of ordenadas) {
    if (!v.constraint) return { recommended: v, fitsParent: true };
    const r = satisfaz(v.constraint, versaoPai);
    if (r === null) continue;
    algumaLegivel = true;
    if (r) return { recommended: v, fitsParent: true };
  }
  return algumaLegivel ? { recommended: ordenadas[0], fitsParent: false } : { recommended: ordenadas[0] };
}

function compareVersionsLoose(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Addons publicados para os mods instalados. `pais` = id do mod na fonte ->
 * versão instalada (pode faltar). Uma requisição por lote de 40 mods.
 */
export async function fetchAddonsForMods(pais: Record<number, string | undefined>): Promise<CatalogAddon[]> {
  const ids = Object.keys(pais).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const resultado: CatalogAddon[] = [];
  for (let i = 0; i < ids.length; i += 40) {
    const lote = ids.slice(i, i + 40);
    let pagina = 1;
    for (;;) {
      const url = new URL(`${activeSource.apiBase}/addons`);
      url.searchParams.set("filter[mod_id]", lote.join(","));
      url.searchParams.set("include", "versions");
      url.searchParams.set("per_page", "50");
      url.searchParams.set("page", String(pagina));
      const res = await forgeFetch(url.toString());
      if (!res.ok) throw new Error(`${activeSource.label} responded HTTP ${res.status} listing addons.`);
      const json: any = await lerJson(res, activeSource.label);
      for (const a of Array.isArray(json?.data) ? json.data : []) {
        const lido = lerAddon(a);
        if (!lido || !lote.includes(lido.modId)) continue;
        const addon = anotarVersoesAddon(lido, pais[lido.modId]);
        resultado.push({ ...addon, ...escolherVersaoAddon(addon, pais[addon.modId]) });
      }
      const ultima = Number(json?.meta?.last_page) || 1;
      if (pagina >= ultima || pagina >= 10) break;
      pagina++;
    }
  }
  return resultado;
}

/**
 * Busca no catálogo de addons inteiro (aba de baixar mods, modo "Addons").
 * A API aceita `sort` mas ignora: a ordem é sempre a dos mais novos. Por isso
 * não há seletor de ordem. `pais` = mods instalados (id na fonte -> versão),
 * pra escolher a versão certa do addon e saber se o pai está instalado.
 */
export async function browseAddons(
  params: { query?: string; page?: number; modIds?: number[]; perPage?: number },
  pais: Record<number, string | undefined>
): Promise<{ items: (CatalogAddon & { parentName?: string; parentInstalled: boolean })[]; page: number; lastPage: number; total: number }> {
  const url = new URL(`${activeSource.apiBase}/addons`);
  url.searchParams.set("include", "versions");
  // Página maior quando a interface vai esconder parte dela (filtro local), como
  // na busca de mods: senão sobra pouca coisa depois de esconder.
  url.searchParams.set("per_page", String(Math.min(50, Math.max(10, Math.floor(params.perPage ?? 20)))));
  url.searchParams.set("page", String(Math.max(1, Math.floor(params.page ?? 1))));
  const q = params.query?.trim();
  if (q) url.searchParams.set("filter[name]", q.slice(0, 100));
  // "Só dos meus mods" / addons de um mod: filtra pelo id do pai na própria API.
  const filtroPais = (params.modIds ?? []).filter((n) => Number.isInteger(n) && n > 0).slice(0, 150);
  if (params.modIds) {
    if (filtroPais.length === 0) return { items: [], page: 1, lastPage: 1, total: 0 };
    url.searchParams.set("filter[mod_id]", filtroPais.join(","));
  }
  const res = await forgeFetch(url.toString());
  if (!res.ok) throw new Error(`${activeSource.label} responded HTTP ${res.status} listing addons.`);
  const json: any = await lerJson(res, activeSource.label);
  const addons = (Array.isArray(json?.data) ? json.data : []).map(lerAddon).filter((a: CatalogAddon | null): a is CatalogAddon => !!a);

  // Nome do mod-pai: uma requisição pra página inteira.
  const nomes = new Map<number, string>();
  const ids = [...new Set(addons.map((a: CatalogAddon) => a.modId))];
  if (ids.length > 0) {
    try {
      const u = new URL(`${activeSource.apiBase}/mods`);
      u.searchParams.set("filter[id]", ids.join(","));
      u.searchParams.set("fields", "id,name");
      u.searchParams.set("per_page", "50");
      const r = await forgeFetch(u.toString());
      if (r.ok) {
        const j: any = await lerJson(r, activeSource.label);
        for (const m of Array.isArray(j?.data) ? j.data : []) {
          if (Number.isInteger(Number(m?.id)) && typeof m?.name === "string") nomes.set(Number(m.id), m.name);
        }
      }
    } catch {
      // sem o nome do pai, o card mostra só o addon
    }
  }

  return {
    items: addons.map((lido: CatalogAddon) => {
      const a = anotarVersoesAddon(lido, pais[lido.modId]);
      return {
        ...a,
        ...escolherVersaoAddon(a, pais[a.modId]),
        parentName: nomes.get(a.modId),
        parentInstalled: a.modId in pais
      };
    }),
    page: Number(json?.meta?.current_page) || 1,
    lastPage: Number(json?.meta?.last_page) || 1,
    total: Number(json?.meta?.total) || addons.length
  };
}
