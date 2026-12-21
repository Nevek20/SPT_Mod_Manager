/**
 * Addons (sp-mod.com): pacotes pequenos que completam um mod já instalado — um
 * preset, um mapa extra, uma tradução. A fonte lista cada addon com o mod-pai
 * (mod_id) e, por versão, a faixa de versão do pai que ele aceita
 * (mod_version_constraint).
 *
 * Instalar um addon NÃO é instalar um mod:
 *  - os arquivos caem DENTRO da pasta do pai (BepInEx/plugins/<pai>/...,
 *    user/mods/<pai>/...), então o registro do pai não pode ser tocado — senão o
 *    pai passaria a ter o id/versão do addon e a checagem de atualização se perde;
 *  - o que o addon sobrescreve do pai é guardado antes, pra remover o addon
 *    devolver o pai como estava;
 *  - se o pai está desativado, o addon vai junto pra pasta desativada.
 *
 * Addon que vem como arquivo solto (sem BepInEx/ nem user/), tipo um .json de
 * preset, não diz onde deve ficar: esse a gente não adivinha, manda pra página.
 */

import fs from "fs";
import path from "path";
import {
  getMetaDir,
  extractArchive,
  flattenWrapperDirs,
  _findMergeRoot,
  isProtectedInstancePath,
  listFilesRelative
} from "./modManager";

export interface InstalledAddon {
  addonId: number;
  name: string;
  version: string;
  /** Id do mod-pai na fonte. */
  modId?: number;
  installedAt: string;
  /** Caminhos relativos à raiz do lado ("server" = serverRoot, "client" = clientRoot). */
  files: { side: "client" | "server"; rel: string; backup?: string }[];
}

export interface AddonInstallInfo {
  addonId: number;
  name: string;
  version: string;
  modId?: number;
}

export interface AddonResult {
  success: boolean;
  message: string;
  /** O arquivo não tem pasta de destino: a pessoa precisa seguir as instruções da página. */
  needsManual?: boolean;
}

function arquivoRegistro(clientRoot: string): string {
  return path.join(getMetaDir(clientRoot), "addons.json");
}

function pastaBackups(clientRoot: string, addonId: number): string {
  return path.join(getMetaDir(clientRoot), "addon-backups", String(addonId));
}

export function listInstalledAddons(clientRoot: string): InstalledAddon[] {
  try {
    const dados = JSON.parse(fs.readFileSync(arquivoRegistro(clientRoot), "utf-8"));
    return Array.isArray(dados) ? dados.filter((a) => a && Number.isInteger(a.addonId) && Array.isArray(a.files)) : [];
  } catch {
    return [];
  }
}

function salvar(clientRoot: string, lista: InstalledAddon[]) {
  const alvo = arquivoRegistro(clientRoot);
  fs.mkdirSync(path.dirname(alvo), { recursive: true });
  const tmp = `${alvo}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(lista, null, 2));
  fs.renameSync(tmp, alvo);
}

/**
 * Normaliza o começo do caminho ("Bepinex/Plugins" -> "BepInEx/plugins"). No
 * Windows tanto faz; no Linux a caixa errada criaria uma segunda pasta ao lado.
 */
export function normalizarRel(rel: string): string {
  const partes = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  const p0 = partes[0]?.toLowerCase();
  if (p0 === "user") {
    partes[0] = "user";
    if (partes[1]?.toLowerCase() === "mods") partes[1] = "mods";
  } else if (p0 === "bepinex") {
    partes[0] = "BepInEx";
    const p1 = partes[1]?.toLowerCase();
    if (p1 === "plugins" || p1 === "patchers" || p1 === "config") partes[1] = p1;
  }
  return partes.join("/");
}

/** Pasta do mod a que o caminho pertence (user/mods/X ou BepInEx/plugins/X), se houver. */
function pastaDoMod(rel: string): { base: string; nome: string } | null {
  const partes = rel.split("/");
  if (partes.length < 4) return null; // arquivo solto direto em mods/ ou plugins/
  if (partes[0] === "user" && partes[1] === "mods") return { base: "user/mods", nome: partes[2] };
  if (partes[0] === "BepInEx" && partes[1] === "plugins") return { base: "BepInEx/plugins", nome: partes[2] };
  return null;
}

/** Se o pai está desativado, o caminho vai pra pasta desativada correspondente. */
function ajustarParaDesativado(rel: string, raiz: string): string {
  const m = pastaDoMod(rel);
  if (!m) return rel;
  const ativo = path.join(raiz, ...m.base.split("/"), m.nome);
  const desativado = path.join(raiz, ...`${m.base}.disabled`.split("/"), m.nome);
  if (!fs.existsSync(ativo) && fs.existsSync(desativado)) return `${m.base}.disabled/${rel.slice(m.base.length + 1)}`;
  return rel;
}

/** O mesmo caminho na pasta ativa e na desativada (o pai pode ter mudado de lado depois). */
function variantes(rel: string): string[] {
  for (const base of ["user/mods", "BepInEx/plugins"]) {
    if (rel.startsWith(`${base}/`)) return [rel, `${base}.disabled/${rel.slice(base.length + 1)}`];
    if (rel.startsWith(`${base}.disabled/`)) return [rel, `${base}/${rel.slice(base.length + 10)}`];
  }
  return [rel];
}

function raizDoLado(side: "client" | "server", clientRoot: string, serverRoot: string): string {
  return side === "server" ? serverRoot : clientRoot;
}

/** Apaga pastas que ficaram vazias, subindo até (sem incluir) a pasta base de mods. */
function podarVazias(raiz: string, rel: string) {
  const partes = rel.split("/");
  for (let n = partes.length - 1; n > 2; n--) {
    const dir = path.join(raiz, ...partes.slice(0, n));
    try {
      if (fs.readdirSync(dir).length > 0) return;
      fs.rmdirSync(dir);
    } catch {
      return;
    }
  }
}

export function uninstallAddon(clientRoot: string, serverRoot: string, addonId: number): AddonResult {
  const lista = listInstalledAddons(clientRoot);
  const item = lista.find((a) => a.addonId === addonId);
  if (!item) return { success: false, message: "This addon isn't installed." };
  try {
    for (const f of item.files) {
      const raiz = raizDoLado(f.side, clientRoot, serverRoot);
      const rel = variantes(f.rel).find((r) => fs.existsSync(path.join(raiz, ...r.split("/")))) ?? f.rel;
      const destino = path.join(raiz, ...rel.split("/"));
      fs.rmSync(destino, { force: true });
      if (f.backup && fs.existsSync(f.backup)) {
        fs.mkdirSync(path.dirname(destino), { recursive: true });
        fs.copyFileSync(f.backup, destino);
      } else {
        podarVazias(raiz, rel);
      }
    }
    fs.rmSync(pastaBackups(clientRoot, addonId), { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      success: false,
      message: `Couldn't remove addon "${item.name}": ${code === "EBUSY" || code === "EPERM" ? "a file is in use. Close the game and the SPT server, then try again." : (err as Error).message}`
    };
  }
  salvar(
    clientRoot,
    lista.filter((a) => a.addonId !== addonId)
  );
  return { success: true, message: `Addon "${item.name}" removed.` };
}

export async function installAddonFromArchive(
  clientRoot: string,
  serverRoot: string,
  archivePath: string,
  info: AddonInstallInfo
): Promise<AddonResult> {
  // Prefixo conhecido pela checagem da instalação: se o app cair no meio, a sobra é achada.
  const tmp = path.join(clientRoot, `.tmp-mod-extract-addon-${Date.now()}`);
  try {
    fs.mkdirSync(tmp, { recursive: true });
    await extractArchive(archivePath, tmp);
    const raizMerge = _findMergeRoot(tmp);
    if (!raizMerge) {
      return {
        success: false,
        needsManual: true,
        message: `Addon "${info.name}" doesn't say where its files go. Follow the instructions on its page.`
      };
    }
    flattenWrapperDirs(raizMerge);

    const arquivos = listFilesRelative(raizMerge)
      .map((orig) => ({ orig, rel: normalizarRel(orig) }))
      .filter(({ rel }) => (rel.startsWith("user/") || rel.startsWith("BepInEx/")) && !isProtectedInstancePath(rel));
    if (arquivos.length === 0) {
      return { success: false, needsManual: true, message: `Addon "${info.name}" has no files to install. Follow the instructions on its page.` };
    }

    // Versão anterior do mesmo addon sai antes (devolve o que ela tinha sobrescrito).
    if (listInstalledAddons(clientRoot).some((a) => a.addonId === info.addonId)) {
      const r = uninstallAddon(clientRoot, serverRoot, info.addonId);
      if (!r.success) return r;
    }

    const backups = pastaBackups(clientRoot, info.addonId);
    const registro: InstalledAddon = {
      addonId: info.addonId,
      name: info.name,
      version: info.version,
      modId: info.modId,
      installedAt: new Date().toISOString(),
      files: []
    };
    try {
      for (const { orig, rel } of arquivos) {
        const side: "client" | "server" = rel.startsWith("user/") ? "server" : "client";
        const raiz = raizDoLado(side, clientRoot, serverRoot);
        const relFinal = ajustarParaDesativado(rel, raiz);
        const destino = path.join(raiz, ...relFinal.split("/"));
        let backup: string | undefined;
        if (fs.existsSync(destino)) {
          backup = path.join(backups, side, ...relFinal.split("/"));
          fs.mkdirSync(path.dirname(backup), { recursive: true });
          fs.copyFileSync(destino, backup);
        }
        fs.mkdirSync(path.dirname(destino), { recursive: true });
        fs.copyFileSync(path.join(raizMerge, ...orig.split("/")), destino);
        registro.files.push({ side, rel: relFinal, backup });
      }
    } catch (err) {
      // Desfaz o que já foi copiado: addon pela metade é pior que nenhum.
      salvar(clientRoot, [...listInstalledAddons(clientRoot).filter((a) => a.addonId !== info.addonId), registro]);
      uninstallAddon(clientRoot, serverRoot, info.addonId);
      const code = (err as NodeJS.ErrnoException).code;
      return {
        success: false,
        message: `Couldn't install addon "${info.name}": ${code === "EBUSY" || code === "EPERM" ? "a file is in use. Close the game and the SPT server, then try again." : (err as Error).message}`
      };
    }
    salvar(clientRoot, [...listInstalledAddons(clientRoot).filter((a) => a.addonId !== info.addonId), registro]);
    return { success: true, message: `Addon "${info.name}" ${info.version} installed.` };
  } catch (err) {
    return { success: false, message: `Couldn't install addon "${info.name}": ${(err as Error).message}` };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
