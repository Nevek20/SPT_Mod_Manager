/**
 * Qual 7-Zip usar no Linux. O 7za do pacote 7zip-bin chega sem permissão de
 * execução, e dentro do AppImage não dá pra dar chmod (sistema de arquivos só
 * leitura) — por isso o chmod tentado, e o 7z do sistema como plano B.
 */
import { escolherBinario7z, mensagem7zFaltando, SEVEN_ZIP_MISSING_MESSAGE, Deps7z } from "../electron/modManager";

let ok = 0,
  fail = 0;
function check(label: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    ok++;
    console.log(`  ok   ${label}`);
  } else {
    fail++;
    console.log(`  FAIL ${label}\n         esperado ${JSON.stringify(want)}\n         obtido   ${JSON.stringify(got)}`);
  }
}

function deps(opts: { exec?: boolean[]; chmod?: boolean; sistema?: Record<string, string> }) {
  const chamadas: string[] = [];
  const exec = [...(opts.exec ?? [])];
  const d: Deps7z = {
    executavel: (p) => {
      chamadas.push(`exec ${p}`);
      return exec.length ? exec.shift()! : false;
    },
    tornarExecutavel: (p) => {
      chamadas.push(`chmod ${p}`);
      return opts.chmod ?? false;
    },
    noPath: (n) => {
      chamadas.push(`path ${n}`);
      return opts.sistema?.[n] ?? null;
    }
  };
  return { d, chamadas };
}

console.log("\nescolha do binário");
{
  const { d, chamadas } = deps({ exec: [true] });
  check("empacotado já executável", escolherBinario7z("/b/7za", "linux", d), "/b/7za");
  check("sem chmod", chamadas.includes("chmod /b/7za"), false);
}
{
  const { d } = deps({ exec: [false, true], chmod: true });
  check("chmod resolve", escolherBinario7z("/b/7za", "linux", d), "/b/7za");
}
{
  const { d } = deps({ exec: [false, false], chmod: false, sistema: { "7z": "/usr/bin/7z" } });
  check("chmod falha, usa o 7z do sistema", escolherBinario7z("/b/7za", "linux", d), "/usr/bin/7z");
}
{
  const { d } = deps({});
  check("nada disponível", escolherBinario7z("/b/7za", "linux", d), null);
}
{
  const { d, chamadas } = deps({});
  check("windows usa o empacotado como sempre", escolherBinario7z("/b/7za", "win32", d), "/b/7za");
  check("windows não consulta nada", chamadas, []);
}

console.log("\nmensagem de 7-Zip faltando");
check("windows: mensagem de sempre", mensagem7zFaltando("win32") === SEVEN_ZIP_MISSING_MESSAGE, true);
check("linux fala do pacote 7zip", mensagem7zFaltando("linux").includes("7zip"), true);
check("linux não fala de .exe", mensagem7zFaltando("linux").includes(".exe"), false);

console.log(`\n${ok} ok, ${fail} falhas\n`);
process.exit(fail ? 1 : 0);
