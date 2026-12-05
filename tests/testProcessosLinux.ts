/** "Já está rodando?" no Linux, lendo /proc (ver electron/launch.ts). */
import fs from "fs";
import os from "os";
import path from "path";
import { processoChamado, estaRodando } from "../electron/launch";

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

(async () => {
  console.log("\ncasamento pelo argv[0]");
  check("servidor nativo", processoChamado("/mnt/data/games/SPT/SPT_Runtime/SPT.Server.Linux\0", "", "SPT.Server.Linux"), true);
  check(
    "jogo sob Wine/Proton (caminho Windows)",
    processoChamado("Z:\\mnt\\data\\games\\SPT\\EscapeFromTarkov.exe\0-force-gfx-jobs\0native\0", "", "EscapeFromTarkov.exe"),
    true
  );
  check("sem diferenciar maiúsculas", processoChamado("z:\\games\\spt\\escapefromtarkov.EXE\0", "", "EscapeFromTarkov.exe"), true);
  check(
    "janela de terminal com o servidor no argumento não conta",
    processoChamado("/usr/bin/kitty\0/mnt/x/SPT_Runtime/SPT.Server.Linux\0", "kitty", "SPT.Server.Linux"),
    false
  );
  check("grep não conta", processoChamado("grep\0EscapeFromTarkov.exe\0", "grep", "EscapeFromTarkov.exe"), false);
  check("dotnet com a dll não conta", processoChamado("/usr/bin/dotnet\0SPT.Server.Linux.dll\0", "dotnet", "SPT.Server.Linux"), false);
  check("cmdline vazia usa o comm truncado", processoChamado("", "SPT.Server.Linu\n", "SPT.Server.Linux"), true);

  console.log("\nlendo um /proc de mentira");
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), "proc-"));
  fs.mkdirSync(path.join(proc, "101"));
  fs.writeFileSync(path.join(proc, "101", "cmdline"), "/mnt/data/games/SPT/SPT_Runtime/SPT.Server.Linux\0");
  fs.writeFileSync(path.join(proc, "101", "comm"), "SPT.Server.Linu\n");
  fs.mkdirSync(path.join(proc, "102")); // processo que sumiu: sem arquivos
  fs.mkdirSync(path.join(proc, "self"));
  check("servidor aberto por fora do app", await estaRodando("/qualquer/SPT.Server.Linux", "linux", proc), true);
  check("jogo fechado", await estaRodando("EscapeFromTarkov.exe", "linux", proc), false);
  check("sem /proc responde false", await estaRodando("x", "linux", "/nonexistent-proc"), false);
  fs.rmSync(proc, { recursive: true, force: true });

  console.log(`\n${ok} ok, ${fail} falhas\n`);
  process.exit(fail ? 1 : 0);
})();
