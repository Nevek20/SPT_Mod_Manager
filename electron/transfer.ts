/**
 * Перенос списка модов между установками SPT.
 *
 * Не копирует файлы модов, если major.minor SPT разный: в Каталоге ищется
 * совместимый релиз, иначе запись Ожидания. При той же линейке пакеты
 * копируются с диска, конфликт имени — пропуск.
 */
import fs from "fs";
import path from "path";
import { storedActiveProfile, type ProfileMod } from "./profiles";
import {
  _copiarArquivo,
  checkSptCompatibility,
  copyRecursive,
  detectSptSemver,
  getMetaDir,
  getModSource,
  gravarJsonAtomico,
  resolveModPath,
  resolveSptInstance,
  scanMods
} from "./modManager";
import { faixaMesmoMinor, mesmoMajorMinor } from "./semver";
import { httpFetch } from "./http";
import type { ModInfo, ModType } from "./types";
import {
  maintainersOf,
  pickPortCandidates,
  stemModName,
  stemTooShort,
  type PortCandidate,
  type PortHit
} from "./modStem";

export type PendingStatus = "waiting" | "unmatched" | "installing" | "failed";

export interface TransferItem {
  key: string;
  name: string;
  forgeName?: string;
  guid?: string;
  forgeId?: number;
  forgeSourceKey?: string;
  type: ModType;
  enabled: boolean;
  id?: string;
  sourceSptVersion?: string;
}

export interface PendingItem {
  key: string;
  name: string;
  forgeName?: string;
  guid?: string;
  forgeId?: number;
  forgeSourceKey?: string;
  enabled: boolean;
  status: PendingStatus;
  sourceSptVersion?: string;
  lastCheckedAt?: string;
  lastError?: string;
}

export type CatalogHit =
  | {
      kind: "install";
      downloadLink: string;
      version?: string;
      forgeName?: string;
      guid?: string;
      author?: string;
      modId?: number;
    }
  | { kind: "waiting" }
  | { kind: "unmatched" };

export type LookupFn = (items: TransferItem[], sptVersion: string) => Promise<Map<string, CatalogHit>>;

export type PreviewAction = "install" | "waiting" | "unmatched" | "already" | "copy" | "clash";

export interface PreviewRow {
  key: string;
  name: string;
  forgeName?: string;
  enabled: boolean;
  action: PreviewAction;
  guid?: string;
  forgeId?: number;
  downloadLink?: string;
  version?: string;
  author?: string;
  modId?: number;
}

export interface PreviewResult {
  success: boolean;
  message: string;
  copyPackages: boolean;
  sourceVersion?: string;
  targetVersion?: string;
  rows: PreviewRow[];
}

const USER_SKIP = new Set(["mods", "mods.disabled", "profiles", "spt-mod-manager"]);

export function identidadePacote(m: { guid?: string; forgeId?: number; forgeSourceKey?: string; name: string }): string {
  if (m.guid) return m.guid;
  if (m.forgeId && m.forgeSourceKey) return `${m.forgeSourceKey}:${m.forgeId}`;
  return m.name;
}

export function previewSameFolder(sourcePath: string, targetPath: string): boolean {
  return path.resolve(sourcePath) === path.resolve(targetPath);
}

function pacotesDoPerfil(mods: ProfileMod[]): TransferItem[] {
  const out: TransferItem[] = [];
  const seen = new Set<string>();
  for (const m of mods) {
    const key = identidadePacote(m);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      name: m.name,
      forgeName: m.forgeName,
      guid: m.guid,
      forgeId: m.forgeId,
      forgeSourceKey: m.forgeSourceKey,
      type: m.type,
      enabled: m.enabled,
      id: m.id
    });
  }
  return out;
}

export function listFromSource(sourceClient: string, sourceServer: string): TransferItem[] {
  const perfil = storedActiveProfile(sourceClient, sourceServer);
  return pacotesDoPerfil(perfil.mods);
}

export function mergePendingItems(existing: PendingItem[], incoming: PendingItem[]): PendingItem[] {
  const out = existing.map((e) => ({ ...e }));
  const keys = new Set(out.map((e) => e.key));
  for (const n of incoming) {
    if (keys.has(n.key)) continue;
    keys.add(n.key);
    out.push({ ...n });
  }
  return out;
}

interface PendingFile {
  profiles: Record<string, PendingItem[]>;
}

function pendingPath(root: string): string {
  return path.join(getMetaDir(root), "pending-transfer.json");
}

function itemPendente(bruto: unknown): PendingItem | null {
  if (!bruto || typeof bruto !== "object") return null;
  const x = bruto as PendingItem;
  return typeof x.key === "string" ? x : null;
}

function readPendingFile(root: string): PendingFile {
  const file = pendingPath(root);
  try {
    if (!fs.existsSync(file)) return { profiles: {} };
    const bruto = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!bruto || typeof bruto !== "object" || !bruto.profiles || typeof bruto.profiles !== "object") return { profiles: {} };
    const profiles: Record<string, PendingItem[]> = {};
    for (const [id, arr] of Object.entries(bruto.profiles as Record<string, unknown>)) {
      if (!Array.isArray(arr)) continue;
      profiles[id] = arr.map(itemPendente).filter((x): x is PendingItem => x !== null);
    }
    return { profiles };
  } catch {
    return { profiles: {} };
  }
}

function gravarPendingFile(root: string, dados: PendingFile) {
  const file = pendingPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  gravarJsonAtomico(file, dados);
}

export function writePending(root: string, profileId: string, items: PendingItem[]) {
  const dados = readPendingFile(root);
  dados.profiles[profileId] = items;
  gravarPendingFile(root, dados);
}

export function listPending(root: string, profileId: string): PendingItem[] {
  return readPendingFile(root).profiles[profileId] ?? [];
}

export function removePending(root: string, profileId: string, key: string) {
  writePending(
    root,
    profileId,
    listPending(root, profileId).filter((p) => p.key !== key)
  );
}

export function deletePendingForProfile(root: string, profileId: string) {
  const dados = readPendingFile(root);
  delete dados.profiles[profileId];
  gravarPendingFile(root, dados);
}

function jaNaCeli(disco: ModInfo[], item: TransferItem): boolean {
  return disco.some((m) => {
    if (item.guid && m.guid && item.guid === m.guid) return true;
    if (item.forgeId && m.forgeModId && item.forgeId === m.forgeModId) return true;
    return m.originalName === item.name;
  });
}

function pastaDestinoExiste(targetClient: string, targetServer: string, parte: { id: string; type: ModType }): boolean {
  return (
    fs.existsSync(resolveModPath(targetClient, targetServer, { ...parte, enabled: true })) ||
    fs.existsSync(resolveModPath(targetClient, targetServer, { ...parte, enabled: false }))
  );
}

function copiarParte(
  sourceClient: string,
  sourceServer: string,
  targetClient: string,
  targetServer: string,
  parte: { id: string; type: ModType; enabled: boolean },
  enabled: boolean
): "copied" | "clash" | "missing" {
  const from = resolveModPath(sourceClient, sourceServer, parte);
  if (!fs.existsSync(from)) return "missing";
  if (pastaDestinoExiste(targetClient, targetServer, parte)) return "clash";
  const to = resolveModPath(targetClient, targetServer, { id: parte.id, type: parte.type, enabled });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  copiarEntrada(from, to);
  if (parte.id.toLowerCase().endsWith(".dll")) {
    const base = parte.id.slice(0, -4);
    const fromC = path.join(path.dirname(from), base);
    const toC = path.join(path.dirname(to), base);
    if (fs.existsSync(fromC) && fs.statSync(fromC).isDirectory() && !fs.existsSync(toC)) copiarEntrada(fromC, toC);
  }
  return "copied";
}

export function copyPackages(
  sourceClient: string,
  sourceServer: string,
  targetClient: string,
  targetServer: string,
  items: TransferItem[]
): { copied: string[]; skippedClash: string[]; missing: string[] } {
  const copied: string[] = [];
  const skippedClash: string[] = [];
  const missing: string[] = [];
  const disco = scanMods(sourceClient, sourceServer);
  for (const item of items) {
    const partes = disco.filter((m) => m.originalName === item.name || (item.guid && m.guid === item.guid) || (item.id && m.id === item.id));
    if (partes.length === 0) {
      missing.push(item.name);
      continue;
    }
    const resultados = partes.map((parte) => copiarParte(sourceClient, sourceServer, targetClient, targetServer, parte, item.enabled));
    if (resultados.includes("copied")) copied.push(item.name);
    else if (resultados.includes("clash")) skippedClash.push(item.name);
    else missing.push(item.name);
  }
  return { copied, skippedClash, missing };
}

function copiarEntrada(from: string, to: string) {
  const st = fs.statSync(from);
  if (st.isDirectory()) copyRecursive(from, to);
  else _copiarArquivo(from, to);
}

export function copyUserTree(sourceServer: string, targetServer: string, opts: { skip: Set<string> }) {
  const from = path.join(sourceServer, "user");
  const to = path.join(targetServer, "user");
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (opts.skip.has(entry.name)) continue;
    const s = path.join(from, entry.name);
    const d = path.join(to, entry.name);
    if (entry.isDirectory()) copyRecursive(s, d);
    else _copiarArquivo(s, d);
  }
}

export function copyBepinexConfig(sourceClient: string, targetClient: string) {
  const from = path.join(sourceClient, "BepInEx", "config");
  const to = path.join(targetClient, "BepInEx", "config");
  if (!fs.existsSync(from)) return;
  copyRecursive(from, to);
}

export function copySaves(sourceServer: string, targetServer: string) {
  const from = path.join(sourceServer, "user", "profiles");
  const to = path.join(targetServer, "user", "profiles");
  if (!fs.existsSync(from)) return { copied: 0 };
  copyRecursive(from, to);
  return { copied: 1 };
}

function controlIniNaUser(userDir: string): string | null {
  if (!fs.existsSync(userDir)) return null;
  try {
    for (const entry of fs.readdirSync(userDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.toLowerCase() !== "sptsettings") continue;
      const p = path.join(userDir, entry.name, "Control.ini");
      if (fs.existsSync(p)) return p;
    }
  } catch {
    // нет списка
  }
  return null;
}

export function findControlIni(root: string): string | null {
  const inst = resolveSptInstance(root);
  const bases = inst ? [inst.instance.serverRoot, inst.instance.clientRoot] : [root];
  const seen = new Set<string>();
  for (const base of bases) {
    if (!base || seen.has(base)) continue;
    seen.add(base);
    const achado = controlIniNaUser(path.join(base, "user"));
    if (achado) return achado;
  }
  return null;
}

function walkKeyNames(node: unknown, fn: (obj: Record<string, unknown>, keyName: string) => void, seen = new Set<unknown>()) {
  if (!node || typeof node !== "object") return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const x of node) walkKeyNames(x, fn, seen);
    return;
  }
  const o = node as Record<string, unknown>;
  if (typeof o.keyName === "string") fn(o, o.keyName);
  for (const v of Object.values(o)) walkKeyNames(v, fn, seen);
}

export function mergeControlIni(sourceText: string, targetText: string): { merged: string; transferred: number; missing: string[] } {
  const source = JSON.parse(sourceText);
  const target = JSON.parse(targetText);
  const srcMap = new Map<string, Record<string, unknown>>();
  walkKeyNames(source, (obj, name) => {
    if (!srcMap.has(name)) srcMap.set(name, obj);
  });
  const seen = new Set<string>();
  walkKeyNames(target, (obj, name) => {
    const src = srcMap.get(name);
    if (!src) return;
    seen.add(name);
    if ("variants" in src) obj.variants = src.variants;
    if ("pressType" in src) obj.pressType = src.pressType;
  });
  const missing = [...srcMap.keys()].filter((k) => !seen.has(k));
  return { merged: JSON.stringify(target, null, 2), transferred: seen.size, missing };
}

function gravarTextoAtomico(target: string, texto: string) {
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, texto, "utf-8");
    fs.renameSync(tmp, target);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // tmp
    }
    fs.writeFileSync(target, texto, "utf-8");
  }
}

function instRoots(pasta: string) {
  const r = resolveSptInstance(pasta);
  if (!r) return null;
  return { client: r.instance.clientRoot, server: r.instance.serverRoot };
}

export function detectVersions(sourcePath: string, targetPath: string): { source?: string; target?: string } {
  const src = instRoots(sourcePath);
  const dst = instRoots(targetPath);
  return {
    source: src ? detectSptSemver(src.client, src.server) : undefined,
    target: dst ? detectSptSemver(dst.client, dst.server) : undefined
  };
}

export function applyKeybinds(sourceRoot: string, targetRoot: string): { success: boolean; message: string; transferred?: number; missing?: string[] } {
  if (previewSameFolder(sourceRoot, targetRoot)) return { success: false, message: "Source and target are the same folder." };
  const srcFile = findControlIni(sourceRoot);
  const tgtFile = findControlIni(targetRoot);
  if (!srcFile) return { success: false, message: "No Control.ini on the source SPT folder." };
  if (!tgtFile) return { success: false, message: "Launch the target SPT once so it creates Control.ini, then try again." };
  const r = mergeControlIni(fs.readFileSync(srcFile, "utf-8"), fs.readFileSync(tgtFile, "utf-8"));
  gravarTextoAtomico(tgtFile, r.merged);
  return { success: true, message: `Keybinds: ${r.transferred} transferred.`, transferred: r.transferred, missing: r.missing };
}

export function copyConfigs(
  sourcePath: string,
  targetPath: string,
  sourceVersion: string | undefined,
  targetVersion: string | undefined
): { success: boolean; message: string } {
  if (previewSameFolder(sourcePath, targetPath)) return { success: false, message: "Source and target are the same folder." };
  if (!mesmoMajorMinor(sourceVersion, targetVersion)) {
    return { success: false, message: "Copy configs requires the same SPT major.minor on both folders." };
  }
  const src = instRoots(sourcePath);
  const dst = instRoots(targetPath);
  if (!src) return { success: false, message: "That folder is not an SPT install." };
  if (!dst) return { success: false, message: "The current instance is not an SPT install." };
  copyBepinexConfig(src.client, dst.client);
  copyUserTree(src.server, dst.server, { skip: USER_SKIP });
  return { success: true, message: "Configs copied." };
}

export function copySavesFrom(
  sourcePath: string,
  targetPath: string,
  sourceVersion: string | undefined,
  targetVersion: string | undefined
): { success: boolean; message: string } {
  if (previewSameFolder(sourcePath, targetPath)) return { success: false, message: "Source and target are the same folder." };
  if (!mesmoMajorMinor(sourceVersion, targetVersion)) {
    return { success: false, message: "Copy SPT saves requires the same SPT major.minor on both folders." };
  }
  const src = instRoots(sourcePath);
  const dst = instRoots(targetPath);
  if (!src) return { success: false, message: "That folder is not an SPT install." };
  if (!dst) return { success: false, message: "The current instance is not an SPT install." };
  copySaves(src.server, dst.server);
  return { success: true, message: "SPT saves copied." };
}

interface CatalogRow {
  id?: number;
  guid?: string;
  name?: string;
  owner?: { name?: string };
  versions?: { version?: string; link?: string; spt_version_constraint?: string }[];
}

function escolherVersao(row: CatalogRow, sptVersion: string): CatalogHit {
  const vers = Array.isArray(row.versions) ? row.versions : [];
  const ok = vers.find((v) => v.link && checkSptCompatibility(v.spt_version_constraint, sptVersion) === "compatible");
  if (ok?.link) {
    return {
      kind: "install",
      downloadLink: ok.link,
      version: ok.version,
      forgeName: row.name,
      guid: row.guid,
      author: row.owner?.name,
      modId: typeof row.id === "number" ? row.id : undefined
    };
  }
  return { kind: "waiting" };
}

async function buscarModsPorGuid(guids: string[], sptVersion?: string): Promise<Map<string, CatalogRow>> {
  const fonte = getModSource();
  const out = new Map<string, CatalogRow>();
  for (let i = 0; i < guids.length; i += 50) {
    const lote = guids.slice(i, i + 50);
    const url = new URL(`${fonte.apiBase}/mods`);
    url.searchParams.set("filter[guid]", lote.join(","));
    if (sptVersion) url.searchParams.set("filter[spt_version]", faixaMesmoMinor(sptVersion));
    url.searchParams.set("include", "versions");
    url.searchParams.set("per_page", "50");
    try {
      const res = await httpFetch(url.toString(), { headers: { Accept: "application/json" } });
      const json = (await res.json()) as { data?: CatalogRow[] };
      const data = Array.isArray(json?.data) ? json.data : [];
      for (const row of data) {
        if (typeof row.guid === "string") out.set(row.guid, row);
      }
    } catch {
      // сеть: остаётся пустым — вызывающий решит waiting/unmatched
    }
  }
  return out;
}

async function buscarPorForgeId(forgeId: number, sptVersion: string): Promise<CatalogHit> {
  try {
    const url = new URL(`${getModSource().apiBase}/mod/${forgeId}`);
    url.searchParams.set("include", "versions");
    const res = await httpFetch(url.toString(), { headers: { Accept: "application/json" } });
    if (!res.ok) return { kind: "unmatched" };
    const json = (await res.json()) as { data?: CatalogRow };
    return json?.data ? escolherVersao(json.data, sptVersion) : { kind: "unmatched" };
  } catch {
    return { kind: "unmatched" };
  }
}

function hitPorGuid(guid: string, sptVersion: string, comVersao: Map<string, CatalogRow>, semVersao: Map<string, CatalogRow>): CatalogHit {
  const row = comVersao.get(guid);
  if (row) return escolherVersao(row, sptVersion);
  return semVersao.has(guid) ? { kind: "waiting" } : { kind: "unmatched" };
}

export async function defaultLookup(items: TransferItem[], sptVersion: string): Promise<Map<string, CatalogHit>> {
  const out = new Map<string, CatalogHit>();
  const guids = [...new Set(items.map((i) => i.guid).filter((g): g is string => !!g))];
  const comVersao = await buscarModsPorGuid(guids, sptVersion);
  const semVersao = await buscarModsPorGuid(
    guids.filter((g) => !comVersao.has(g)),
    undefined
  );
  for (const item of items) {
    if (item.guid) out.set(item.key, hitPorGuid(item.guid, sptVersion, comVersao, semVersao));
    else if (item.forgeId) out.set(item.key, await buscarPorForgeId(item.forgeId, sptVersion));
    else out.set(item.key, { kind: "unmatched" });
  }
  return out;
}

function baseRow(item: TransferItem, action: PreviewAction): PreviewRow {
  return { key: item.key, name: item.name, forgeName: item.forgeName, enabled: item.enabled, action, guid: item.guid, forgeId: item.forgeId };
}

function linhaPreview(item: TransferItem, discoDst: ModInfo[], discoSrc: ModInfo[], same: boolean, hit: CatalogHit): PreviewRow {
  if (jaNaCeli(discoDst, item)) return baseRow(item, "already");
  if (same && noDisco(discoSrc, item)) {
    return baseRow(item, discoDestClash(discoDst, item) ? "clash" : "copy");
  }
  if (hit.kind !== "install") return baseRow(item, hit.kind);
  return {
    ...baseRow(item, "install"),
    forgeName: hit.forgeName ?? item.forgeName,
    guid: hit.guid ?? item.guid,
    forgeId: hit.modId ?? item.forgeId,
    downloadLink: hit.downloadLink,
    version: hit.version,
    author: hit.author,
    modId: hit.modId
  };
}

export async function previewTransfer(
  sourcePath: string,
  targetPath: string,
  sourceVersion: string | undefined,
  targetVersion: string | undefined,
  lookup: LookupFn = defaultLookup
): Promise<PreviewResult> {
  if (previewSameFolder(sourcePath, targetPath)) {
    return { success: false, message: "Source and target are the same folder.", copyPackages: false, rows: [] };
  }
  const src = instRoots(sourcePath);
  const dst = instRoots(targetPath);
  if (!src) return { success: false, message: "That folder is not an SPT install.", copyPackages: false, rows: [] };
  if (!dst) return { success: false, message: "The current instance is not an SPT install.", copyPackages: false, rows: [] };
  const items = listFromSource(src.client, src.server).map((i) => ({ ...i, sourceSptVersion: sourceVersion }));
  const same = mesmoMajorMinor(sourceVersion, targetVersion);
  const discoSrc = scanMods(src.client, src.server);
  const discoDst = scanMods(dst.client, dst.server);
  const precisaCatalogo = items.some((item) => !jaNaCeli(discoDst, item) && !(same && noDisco(discoSrc, item)));
  const hits = targetVersion && precisaCatalogo ? await lookup(items, targetVersion) : new Map<string, CatalogHit>();
  const rows = items.map((item) => linhaPreview(item, discoDst, discoSrc, same, hits.get(item.key) ?? { kind: "unmatched" }));
  return {
    success: true,
    message: "",
    copyPackages: same,
    sourceVersion,
    targetVersion,
    rows
  };
}

function noDisco(disco: ModInfo[], item: TransferItem): boolean {
  return disco.some((m) => m.originalName === item.name || (item.guid && m.guid === item.guid) || (item.id && m.id === item.id));
}

function discoDestClash(disco: ModInfo[], item: TransferItem): boolean {
  return disco.some((m) => m.originalName === item.name || m.id === item.id);
}

function pendingDeLinha(r: PreviewRow, sourceSptVersion: string | undefined, status?: PendingStatus): PendingItem {
  return {
    key: r.key,
    name: r.name,
    forgeName: r.forgeName,
    guid: r.guid,
    forgeId: r.forgeId,
    enabled: r.enabled,
    status: status ?? (r.action === "unmatched" ? "unmatched" : r.action === "install" ? "installing" : "waiting"),
    sourceSptVersion
  };
}

function linhaInstall(p: { key: string; name: string; forgeName?: string; enabled: boolean; guid?: string; forgeId?: number }, hit: Extract<CatalogHit, { kind: "install" }>): PreviewRow {
  return {
    key: p.key,
    name: p.name,
    forgeName: hit.forgeName ?? p.forgeName,
    enabled: p.enabled,
    action: "install",
    guid: hit.guid ?? p.guid,
    forgeId: hit.modId ?? p.forgeId,
    downloadLink: hit.downloadLink,
    version: hit.version,
    author: hit.author,
    modId: hit.modId
  };
}

export async function startTransfer(
  sourcePath: string,
  targetPath: string,
  sourceVersion: string | undefined,
  targetVersion: string | undefined,
  targetProfileId: string,
  lookup: LookupFn = defaultLookup
): Promise<{ success: boolean; message: string; pending: PendingItem[]; toInstall: PreviewRow[]; copied: string[] }> {
  const prev = await previewTransfer(sourcePath, targetPath, sourceVersion, targetVersion, lookup);
  if (!prev.success) return { success: false, message: prev.message, pending: [], toInstall: [], copied: [] };
  const src = instRoots(sourcePath)!;
  const dst = instRoots(targetPath)!;
  const items = listFromSource(src.client, src.server);
  let copied: string[] = [];
  if (prev.copyPackages) {
    const forCopy = items.filter((i) => prev.rows.find((r) => r.key === i.key)?.action === "copy");
    copied = copyPackages(src.client, src.server, dst.client, dst.server, forCopy).copied;
  }
  const toInstall = prev.rows.filter((r) => r.action === "install");
  const pendingNew = prev.rows.filter((r) => r.action === "waiting" || r.action === "unmatched").map((r) => pendingDeLinha(r, sourceVersion));
  const installing = toInstall.map((r) => pendingDeLinha({ ...r, action: "install" }, sourceVersion, "installing"));
  const merged = mergePendingItems(listPending(dst.client, targetProfileId), [...pendingNew, ...installing]);
  writePending(dst.client, targetProfileId, merged);
  return { success: true, message: "Transfer started.", pending: pendingNew, toInstall, copied };
}

export async function recheckPending(
  targetPath: string,
  targetVersion: string | undefined,
  profileId: string,
  items: PendingItem[],
  lookup: LookupFn = defaultLookup
): Promise<{ pending: PendingItem[]; toInstall: PreviewRow[] }> {
  const dst = instRoots(targetPath);
  if (!dst || !targetVersion) return { pending: items, toInstall: [] };
  const asItems: TransferItem[] = items.map((p) => ({
    key: p.key,
    name: p.name,
    forgeName: p.forgeName,
    guid: p.guid,
    forgeId: p.forgeId,
    forgeSourceKey: p.forgeSourceKey,
    type: "unknown",
    enabled: p.enabled
  }));
  const still: PendingItem[] = [];
  const toInstall: PreviewRow[] = [];
  const now = new Date().toISOString();
  const disco = scanMods(dst.client, dst.server);
  const hits = await lookup(asItems, targetVersion);
  for (const p of items) {
    if (jaNaCeli(disco, { ...p, type: "unknown" })) continue;
    const hit = hits.get(p.key) ?? { kind: "unmatched" as const };
    if (hit.kind === "install") toInstall.push(linhaInstall(p, hit));
    else still.push({ ...p, status: hit.kind, lastCheckedAt: now });
  }
  const installing: PendingItem[] = toInstall.map((r) => ({
    key: r.key,
    name: r.name,
    forgeName: r.forgeName,
    guid: r.guid,
    forgeId: r.forgeId,
    enabled: r.enabled,
    status: "installing" as const,
    sourceSptVersion: items.find((p) => p.key === r.key)?.sourceSptVersion
  }));
  const checados = new Set(items.map((p) => p.key));
  const outros = listPending(dst.client, profileId).filter((p) => !checados.has(p.key));
  writePending(dst.client, profileId, mergePendingItems(outros, [...still, ...installing]));
  return { pending: listPending(dst.client, profileId), toInstall };
}

export function setPendingStatus(root: string, profileId: string, key: string, status: PendingStatus, lastError?: string) {
  const items = listPending(root, profileId);
  const i = items.findIndex((p) => p.key === key);
  if (i < 0) return;
  items[i] = { ...items[i], status, lastError, lastCheckedAt: new Date().toISOString() };
  writePending(root, profileId, items);
}

export function linkPendingItem(root: string, profileId: string, key: string, forgeId: number, guid?: string): PendingItem | null {
  const items = listPending(root, profileId);
  const i = items.findIndex((p) => p.key === key);
  if (i < 0) return null;
  items[i] = { ...items[i], forgeId, guid: guid ?? items[i].guid, status: "waiting" };
  writePending(root, profileId, items);
  return items[i];
}

export type SuggestPortsReason = "need-link" | "empty-stem" | "not-found";

export async function suggestPortsForPending(
  root: string,
  profileId: string,
  key: string,
  sptVersion: string
): Promise<{ success: boolean; reason?: SuggestPortsReason; candidates: PortCandidate[] }> {
  const item = listPending(root, profileId).find((p) => p.key === key);
  if (!item) return { success: false, reason: "not-found", candidates: [] };
  if (!item.forgeId && !item.guid) return { success: false, reason: "need-link", candidates: [] };
  const card = await fetchCatalogCard(item.forgeId, item.guid);
  if (!card) return { success: false, reason: "need-link", candidates: [] };
  const title = item.forgeName || card.name || item.name;
  const stem = stemModName(title);
  if (stemTooShort(stem)) return { success: false, reason: "empty-stem", candidates: [] };
  const queries = [...new Set([title, stem].filter(Boolean))];
  const hits = await fetchNameHits(queries, sptVersion);
  return {
    success: true,
    candidates: pickPortCandidates({
      queryName: title,
      querySlug: card.slug,
      maintainers: maintainersOf(card),
      currentId: card.id,
      sptVersion,
      hits
    })
  };
}

function asPortHit(row: unknown): PortHit | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  if (typeof r.id !== "number" || !Number.isInteger(r.id) || r.id <= 0) return null;
  return {
    id: r.id,
    name: typeof r.name === "string" ? r.name : "",
    slug: typeof r.slug === "string" ? r.slug : "",
    owner: r.owner && typeof r.owner === "object" ? (r.owner as PortHit["owner"]) : undefined,
    additional_authors: Array.isArray(r.additional_authors) ? (r.additional_authors as PortHit["additional_authors"]) : [],
    versions: Array.isArray(r.versions) ? (r.versions as PortHit["versions"]) : [],
    updated_at: typeof r.updated_at === "string" ? r.updated_at : undefined
  };
}

async function fetchCatalogCard(forgeId?: number, guid?: string): Promise<PortHit | null> {
  if (forgeId) {
    try {
      const url = new URL(`${getModSource().apiBase}/mod/${forgeId}`);
      url.searchParams.set("include", "versions");
      const res = await httpFetch(url.toString(), { headers: { Accept: "application/json" } });
      if (res.ok) {
        const json = (await res.json()) as { data?: unknown };
        const hit = asPortHit(json?.data);
        if (hit) return hit;
      }
    } catch {
      // id мёртв — ниже guid, если есть
    }
  }
  if (!guid) return null;
  try {
    const url = new URL(`${getModSource().apiBase}/mods`);
    url.searchParams.set("filter[guid]", guid);
    url.searchParams.set("include", "versions");
    url.searchParams.set("per_page", "5");
    const res = await httpFetch(url.toString(), { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: unknown[] };
    const rows = Array.isArray(json?.data) ? json.data : [];
    return asPortHit(rows[0]);
  } catch {
    return null;
  }
}

async function fetchNameHits(queries: string[], sptVersion: string): Promise<PortHit[]> {
  const batches = await Promise.all(
    queries.map(async (q) => {
      const url = new URL(`${getModSource().apiBase}/mods`);
      url.searchParams.set("filter[name]", q);
      if (sptVersion) url.searchParams.set("filter[spt_version]", faixaMesmoMinor(sptVersion));
      url.searchParams.set("include", "versions");
      url.searchParams.set("per_page", "10");
      try {
        const res = await httpFetch(url.toString(), { headers: { Accept: "application/json" } });
        if (!res.ok) return [] as PortHit[];
        const json = (await res.json()) as { data?: unknown[] };
        const rows = Array.isArray(json?.data) ? json.data : [];
        return rows.map(asPortHit).filter((hit): hit is PortHit => hit !== null);
      } catch {
        return [] as PortHit[];
      }
    })
  );
  const byId = new Map<number, PortHit>();
  for (const hit of batches.flat()) byId.set(hit.id, hit);
  return [...byId.values()];
}

export type { PortCandidate };

export { mesmoMajorMinor };
