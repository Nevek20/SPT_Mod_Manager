/**
 * Mensagens que mudam no Linux: o nome do executável (SPT.Server.Linux em vez
 * de SPT.Server.exe) e as duas mensagens novas (sem terminal, sem 7-Zip). Em
 * português precisam continuar traduzidas, e a dica dos botões não pode falar
 * de .exe no Linux.
 */
import { translateBackendMessage, translate, SUPPORTED_LANGS } from "../src/i18n";
import { mensagem7zFaltando } from "../electron/modManager";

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

const pt = (m: string) => translateBackendMessage(m, "pt-BR");

console.log("\nnome do executável nas mensagens do backend");
check(
  "instância não encontrada (linux)",
  pt("Couldn't find an SPT instance in that folder or its direct subfolders. Select the folder that has SPT.Server.Linux."),
  "Não achei uma instância SPT nessa pasta nem nas subpastas diretas dela. Selecione a pasta que tem o SPT.Server.Linux."
);
check(
  "instância não encontrada (windows, igual a antes)",
  pt("Couldn't find an SPT instance in that folder or its direct subfolders. Select the folder that has SPT.Server.exe."),
  "Não achei uma instância SPT nessa pasta nem nas subpastas diretas dela. Selecione a pasta que tem o SPT.Server.exe."
);
check("servidor linux não encontrado", pt("SPT.Server.Linux wasn't found in this instance."), "O SPT.Server.Linux não foi encontrado nesta instância.");
check("launcher linux não encontrado", pt("SPT.Launcher.Linux wasn't found in this instance."), "O SPT.Launcher.Linux não foi encontrado nesta instância.");
check("launcher windows igual a antes", pt("SPT.Launcher.exe wasn't found in this instance."), "O SPT.Launcher.exe não foi encontrado nesta instância.");

console.log("\nmensagens novas do linux");
check(
  "servidor sem terminal",
  pt("Starting the SPT server in the background (no terminal emulator found, so no console window). Its log is in user/logs."),
  "Iniciando o servidor do SPT em segundo plano (nenhum emulador de terminal encontrado, então sem janela de console). O log fica em user/logs."
);
check(
  "7-Zip faltando no linux",
  pt(mensagem7zFaltando("linux")),
  "O 7-Zip que vem com o app (7za) não pôde ser executado e nenhum 7-Zip foi encontrado no sistema. Instale o 7zip (ou p7zip) pelos pacotes da sua distribuição e tente de novo."
);
check(
  "terminal que falhou ao abrir",
  pt("Couldn't open the terminal (ptyxis exited with code 1)."),
  "Não consegui abrir o terminal (ptyxis saiu com código 1)."
);

console.log("\ndica dos botões usa o nome do executável da plataforma");
for (const lang of SUPPORTED_LANGS) {
  check(`${lang}: servidor`, translate(lang, "header.startServerTitle", { exe: "SPT.Server.Linux" }).includes("SPT.Server.Linux"), true);
  check(`${lang}: launcher`, translate(lang, "header.startLauncherTitle", { exe: "SPT.Launcher.Linux" }).includes("SPT.Launcher.Linux"), true);
}

console.log(`\n${ok} ok, ${fail} falhas\n`);
process.exit(fail ? 1 : 0);
