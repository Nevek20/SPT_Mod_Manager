/**
 * "Testar conexão" (issue #8).
 *
 * Quando o download falha com um "fetch failed" seco, quem relata não tem como
 * saber se o problema é o DNS, o antivírus, o provedor bloqueando o host ou a
 * fonte fora do ar. Este teste bate em cada lugar de onde o app baixa algo (a
 * API e o site de cada fonte, e o GitHub, onde mora a maioria dos arquivos de
 * mod) e devolve, pra cada um, o tempo e o erro de verdade, já classificado.
 *
 * Não muda nada: só lê. O fetch vem por parâmetro pra dar pra testar sem rede.
 */

import { MOD_SOURCES } from "./sources";

export type ConnectionProblem = "dns" | "reset" | "refused" | "cert" | "timeout" | "http" | "other";

export interface ConnectionTarget {
  id: string;
  label: string;
  url: string;
  /** Fonte a que o alvo pertence; sem isso é usado por todas (GitHub). */
  sourceKey?: string;
  /** API precisa responder 2xx. Site e GitHub: qualquer resposta HTTP prova que o caminho até lá está aberto. */
  exigeOk: boolean;
}

export interface ConnectionResult {
  id: string;
  sourceKey?: string;
  label: string;
  host: string;
  ok: boolean;
  ms: number;
  status?: number;
  /** Erro como veio da pilha de rede, com o código (ENOTFOUND, ERR_CONNECTION_RESET...). */
  error?: string;
  problem?: ConnectionProblem;
}

export function alvosPadrao(): ConnectionTarget[] {
  const alvos: ConnectionTarget[] = [];
  for (const s of MOD_SOURCES) {
    const host = new URL(s.siteUrl).hostname;
    alvos.push({ id: `${s.key}:api`, label: `${host} (API)`, url: `${s.apiBase}/ping`, exigeOk: true, sourceKey: s.key });
    alvos.push({ id: `${s.key}:site`, label: host, url: s.siteUrl, exigeOk: false, sourceKey: s.key });
  }
  // A maioria dos links de download da fonte redireciona pra um release do GitHub.
  alvos.push({ id: "github", label: "github.com (downloads)", url: "https://github.com/", exigeOk: false });
  alvos.push({
    id: "github-files",
    label: "objects.githubusercontent.com (downloads)",
    url: "https://objects.githubusercontent.com/",
    exigeOk: false
  });
  return alvos;
}

/** Classifica o erro pra UI dar uma dica que a pessoa consiga seguir. */
export function classificarErro(texto: string): ConnectionProblem {
  const t = texto.toUpperCase();
  if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/.test(t)) return "dns";
  if (/CERT|SSL|TLS|SELF.SIGNED|UNABLE_TO_VERIFY|ERR_BAD_SSL/.test(t)) return "cert";
  if (/TIMEOUT|TIMED.OUT|ETIMEDOUT/.test(t)) return "timeout";
  if (/ECONNREFUSED|ERR_CONNECTION_REFUSED/.test(t)) return "refused";
  if (/ECONNRESET|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|EPIPE|SOCKET HANG UP|ERR_CONNECTION_ABORTED|ERR_EMPTY_RESPONSE/.test(t)) return "reset";
  return "other";
}

function hostDe(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export async function testConnections(
  fetcher: (url: string, init?: RequestInit) => Promise<Response>,
  alvos: ConnectionTarget[] = alvosPadrao(),
  timeoutMs = 10000,
  agora: () => number = () => Date.now()
): Promise<ConnectionResult[]> {
  // Em paralelo: com um host travado no timeout, o teste inteiro não leva 10 s por alvo.
  return Promise.all(
    alvos.map(async (alvo): Promise<ConnectionResult> => {
      const base = { id: alvo.id, label: alvo.label, host: hostDe(alvo.url), sourceKey: alvo.sourceKey };
      const inicio = agora();
      try {
        const res = await fetcher(alvo.url, {
          method: "GET",
          headers: { Accept: alvo.exigeOk ? "application/json" : "text/html" },
          redirect: "follow",
          signal: AbortSignal.timeout(timeoutMs)
        });
        const ms = agora() - inicio;
        // O corpo não interessa; libera a conexão.
        res.body?.cancel().catch(() => {});
        if (alvo.exigeOk && !res.ok) return { ...base, ok: false, ms, status: res.status, error: `HTTP ${res.status}`, problem: "http" };
        return { ...base, ok: true, ms, status: res.status };
      } catch (err) {
        const ms = agora() - inicio;
        const nome = (err as { name?: string } | null)?.name;
        if (nome === "TimeoutError" || nome === "AbortError") {
          return { ...base, ok: false, ms, error: `No answer in ${Math.round(timeoutMs / 1000)} s`, problem: "timeout" };
        }
        const texto = err instanceof Error ? err.message : String(err);
        return { ...base, ok: false, ms, error: texto, problem: classificarErro(texto) };
      }
    })
  );
}

/** Texto pra colar num relato de bug: uma linha por alvo. */
export function resumoTexto(resultados: ConnectionResult[]): string {
  return resultados
    .map((r) => (r.ok ? `OK   ${r.label} ${r.ms} ms${r.status ? ` (HTTP ${r.status})` : ""}` : `FAIL ${r.label}: ${r.error ?? "?"}`))
    .join("\n");
}
