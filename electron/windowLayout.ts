/**
 * Tamanho e modo da janela entre sessões: o que se grava ao fechar é o
 * tamanho *normal* (não o retângulo do fullscreen), mais as flags.
 */
export const DEFAULT_WINDOW_SIZE = { width: 1100, height: 750 };

export type WindowLayout = {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
  fullscreen: boolean;
};

export type WorkArea = { x: number; y: number; width: number; height: number };

function inteiro(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : undefined;
}

function lado(v: unknown, minimo: number, padrao: number): number {
  const n = inteiro(v);
  return n !== undefined && n >= minimo ? n : padrao;
}

function cruza(a: WorkArea, b: WorkArea): boolean {
  return a.x + a.width > b.x && a.y + a.height > b.y && a.x < b.x + b.width && a.y < b.y + b.height;
}

export function parseWindowLayout(raw: unknown, workArea?: WorkArea): WindowLayout {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const width = lado(o.width, 400, DEFAULT_WINDOW_SIZE.width);
  const height = lado(o.height, 300, DEFAULT_WINDOW_SIZE.height);
  const maximized = o.maximized === true;
  const fullscreen = o.fullscreen === true;
  const x = inteiro(o.x);
  const y = inteiro(o.y);
  if (x === undefined || y === undefined) return { width, height, maximized, fullscreen };
  if (workArea && !cruza({ x, y, width, height }, workArea)) return { width, height, maximized, fullscreen };
  return { x, y, width, height, maximized, fullscreen };
}

export function snapshotFromNormalBounds(
  bounds: { x: number; y: number; width: number; height: number },
  flags: { maximized: boolean; fullscreen: boolean }
): WindowLayout {
  return {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(400, Math.round(bounds.width)),
    height: Math.max(300, Math.round(bounds.height)),
    maximized: flags.maximized,
    fullscreen: flags.fullscreen
  };
}
