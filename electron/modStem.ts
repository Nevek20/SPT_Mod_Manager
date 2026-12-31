/**
 * Стем имени мода и отбор Портов: Jaccard + пересечение Maintainer.
 * Без сети — вызывающий ходит в Каталог.
 */
import { mesmoMajorMinor, satisfaz } from "./semver";

const STOP = new Set(["a", "an", "the", "to", "into", "of", "for", "and", "with"]);
const SUFFIX = new Set(["reupload", "port", "unofficial", "fork", "remix", "forked"]);

function slugifyName(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .replace(/[^a-zA-Z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

function isVersionToken(token: string): boolean {
  return /^(v?\d+(?:\.\d+){0,3}|\d+x|\d{3,4})$/i.test(token);
}

function tokensOf(stem: string): string[] {
  return stem.split(/\s+/).filter(Boolean);
}

function longTokens(tokens: string[]): string[] {
  return tokens.filter((t) => t.length >= 4);
}

export function stemModName(value: string): string {
  const withoutPossessive = value.trim().replace(/^[A-Za-z0-9]+(?:'[sS])\s+/, "");
  const slug = slugifyName(withoutPossessive);
  let tokens = slug.split("-").filter(Boolean);
  tokens = tokens.filter((t) => !STOP.has(t) && !SUFFIX.has(t) && !isVersionToken(t));
  while (longTokens(tokens.slice(1)).length >= 4) tokens = tokens.slice(1);
  return tokens.join(" ");
}

export function stemTooShort(stem: string): boolean {
  return longTokens(tokensOf(stem)).length < 3;
}

function stemCharLength(stem: string): number {
  return stem.replace(/\s+/g, "").length;
}

export function jaccardStems(a: string, b: string): number {
  const left = new Set(tokensOf(a));
  const right = new Set(tokensOf(b));
  if (left.size === 0 && right.size === 0) return 1;
  let inter = 0;
  for (const t of left) if (right.has(t)) inter++;
  const union = left.size + right.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function similarityThreshold(stemA: string, stemB: string): number {
  const L = Math.min(stemCharLength(stemA), stemCharLength(stemB));
  return Math.max(0.5, 0.5 + 0.5 * (1 - Math.min(L, 24) / 24));
}

export function namesSimilar(query: string, candidateName: string, candidateSlug?: string): boolean {
  const q = stemModName(query);
  const targets = [candidateName, candidateSlug].filter((v): v is string => !!v);
  return targets.some((t) => {
    const c = stemModName(t);
    return jaccardStems(q, c) >= similarityThreshold(q, c);
  });
}

export function maintainersOf(card: {
  owner?: { id?: number | null } | null;
  additional_authors?: Array<{ id?: number | null }> | null;
}): number[] {
  const ids: number[] = [];
  const seen = new Set<number>();
  const add = (id: number | null | undefined) => {
    if (typeof id === "number" && Number.isInteger(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };
  add(card.owner?.id);
  for (const a of card.additional_authors ?? []) add(a.id);
  return ids;
}

export function sharesMaintainer(a: number[], b: number[]): boolean {
  const right = new Set(b);
  return a.some((id) => right.has(id));
}

export interface PortHit {
  id: number;
  name: string;
  slug: string;
  owner?: { id?: number; name?: string };
  additional_authors?: Array<{ id?: number; name?: string }>;
  versions?: Array<{ version?: string; link?: string; spt_version_constraint?: string }>;
  updated_at?: string;
}

export interface PortCandidate {
  id: number;
  name: string;
  slug: string;
  author: string;
  version?: string;
  best: boolean;
}

function compatibleVersion(hit: PortHit, sptVersion: string): { version?: string; constraint?: string } | null {
  const vers = Array.isArray(hit.versions) ? hit.versions : [];
  const ok = vers.find((v) => v.link && satisfaz(v.spt_version_constraint, sptVersion) === true);
  return ok ? { version: ok.version, constraint: ok.spt_version_constraint } : null;
}

function constraintSameLine(constraint: string | undefined, sptVersion: string): boolean {
  const m = constraint?.match(/\d+\.\d+/);
  return !!m && mesmoMajorMinor(m[0], sptVersion);
}

export function pickPortCandidates(opts: {
  queryName: string;
  querySlug?: string;
  maintainers: number[];
  currentId?: number;
  sptVersion: string;
  hits: PortHit[];
}): PortCandidate[] {
  const ranked: Array<PortCandidate & { sameLine: boolean; updated: string }> = [];
  for (const hit of opts.hits) {
    if (hit.id === opts.currentId) continue;
    if (!sharesMaintainer(opts.maintainers, maintainersOf(hit))) continue;
    const byName = namesSimilar(opts.queryName, hit.name, hit.slug);
    const bySlug = opts.querySlug ? namesSimilar(opts.querySlug, hit.name, hit.slug) : false;
    if (!byName && !bySlug) continue;
    const ver = compatibleVersion(hit, opts.sptVersion);
    if (!ver) continue;
    ranked.push({
      id: hit.id,
      name: hit.name,
      slug: hit.slug,
      author: hit.owner?.name || "",
      version: ver.version,
      best: false,
      sameLine: constraintSameLine(ver.constraint, opts.sptVersion),
      updated: hit.updated_at || ""
    });
  }
  ranked.sort((a, b) => {
    if (a.sameLine !== b.sameLine) return a.sameLine ? -1 : 1;
    return b.updated.localeCompare(a.updated);
  });
  return ranked.map((row, i) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    author: row.author,
    version: row.version,
    best: i === 0
  }));
}
