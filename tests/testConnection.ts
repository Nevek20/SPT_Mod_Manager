// Testar conexão (issue #8): classificação do erro e montagem do resultado,
// com um fetch falso (sem rede).
import { testConnections, classificarErro, alvosPadrao, resumoTexto, type ConnectionTarget } from "../electron/connection";

let falhas = 0;
function check(cond: boolean, msg: string) {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${msg}`);
  if (!cond) falhas++;
}

// --- classificação ---
check(classificarErro("fetch failed (ENOTFOUND, sp-mod.com)") === "dns", "ENOTFOUND -> dns");
check(classificarErro("net::ERR_NAME_NOT_RESOLVED") === "dns", "ERR_NAME_NOT_RESOLVED -> dns");
check(classificarErro("net::ERR_CONNECTION_RESET") === "reset", "ERR_CONNECTION_RESET -> reset");
check(classificarErro("fetch failed (ECONNRESET, github.com)") === "reset", "ECONNRESET -> reset");
check(classificarErro("fetch failed (ECONNREFUSED, x)") === "refused", "ECONNREFUSED -> refused");
check(classificarErro("fetch failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE, x)") === "cert", "certificado -> cert");
check(classificarErro("net::ERR_CERT_AUTHORITY_INVALID") === "cert", "ERR_CERT -> cert");
check(classificarErro("connect ETIMEDOUT 1.2.3.4:443") === "timeout", "ETIMEDOUT -> timeout");
check(classificarErro("something weird") === "other", "desconhecido -> other");

// --- alvos ---
const alvos = alvosPadrao();
check(alvos.some((a) => a.url === "https://sp-mod.com/api/v0/ping" && a.exigeOk), "API da sp-mod exige 2xx");
check(alvos.some((a) => a.id === "github"), "GitHub (downloads) entra no teste");
check(new Set(alvos.map((a) => a.id)).size === alvos.length, "ids únicos");

// --- execução com fetch falso ---
const teste: ConnectionTarget[] = [
  { id: "api-ok", label: "api ok", url: "https://a.test/api/ping", exigeOk: true },
  { id: "api-503", label: "api 503", url: "https://b.test/api/ping", exigeOk: true },
  { id: "site-404", label: "site 404", url: "https://c.test/", exigeOk: false },
  { id: "dns", label: "dns", url: "https://d.test/", exigeOk: false },
  { id: "lento", label: "lento", url: "https://e.test/", exigeOk: false }
];
const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
  if (url.startsWith("https://a.test")) return new Response("{}", { status: 200 });
  if (url.startsWith("https://b.test")) return new Response("down", { status: 503 });
  if (url.startsWith("https://c.test")) return new Response("nope", { status: 404 });
  if (url.startsWith("https://d.test")) throw new Error("fetch failed (ENOTFOUND, d.test)");
  // "lento": só termina quando o sinal aborta
  return new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });
};

// O timer do AbortSignal.timeout não segura o processo: sem isto o Node sai
// antes do alvo "lento" terminar e o teste "passa" sem ter rodado.
const vivo = setInterval(() => {}, 1000);

(async () => {
  const r = await testConnections(fakeFetch, teste, 200);
  const por = Object.fromEntries(r.map((x) => [x.id, x]));
  check(r.length === teste.length && r.map((x) => x.id).join() === teste.map((x) => x.id).join(), "um resultado por alvo, na ordem");
  check(por["api-ok"].ok && por["api-ok"].status === 200, "API 200 -> ok");
  check(!por["api-503"].ok && por["api-503"].problem === "http" && por["api-503"].error === "HTTP 503", "API 503 -> falha http");
  check(por["site-404"].ok, "site que responde 404 ainda prova que o caminho está aberto");
  check(!por["dns"].ok && por["dns"].problem === "dns" && por["dns"].host === "d.test", "erro de DNS classificado, com host");
  check(!por["lento"].ok && por["lento"].problem === "timeout", "sem resposta -> timeout");

  const texto = resumoTexto(r);
  check(texto.split("\n").length === teste.length, "relato: uma linha por alvo");
  check(/^FAIL dns: fetch failed \(ENOTFOUND/m.test(texto), "relato traz o erro de verdade");

  console.log(falhas === 0 ? "\nTodos os testes de conexão passaram." : `\n${falhas} falha(s).`);
  clearInterval(vivo);
  process.exit(falhas === 0 ? 0 : 1);
})();
