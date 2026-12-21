// Suporte a Linux (0.9.0): achar SPT.Server.Linux / SPT.Launcher.Linux, a
// ordem de preferência por plataforma, como iniciar, e como saber se está aberto.
import fs from "fs";
import os from "os";
import path from "path";
import { findSptExecutable, resolveSptInstance } from "../electron/modManager";
import { comandosLinux, processoNaLista } from "../electron/launch";

let falhas = 0;
function check(cond: boolean, msg: string) {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${msg}`);
  if (!cond) falhas++;
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), "linux-"));
const jogo = path.join(base, "SPT");
const runtime = path.join(jogo, "SPT_Runtime");
fs.mkdirSync(path.join(jogo, "BepInEx", "plugins"), { recursive: true });
fs.mkdirSync(path.join(runtime, "user", "mods"), { recursive: true });
fs.writeFileSync(path.join(jogo, "EscapeFromTarkov.exe"), "");

// --- layout só com build nativo ---
fs.writeFileSync(path.join(runtime, "SPT.Server.Linux"), "");
fs.writeFileSync(path.join(runtime, "SPT.Launcher.Linux"), "");
const inst = resolveSptInstance(jogo)?.instance;
check(inst?.serverRoot === runtime && inst?.clientRoot === jogo, "SPT_Runtime com SPT.Server.Linux é reconhecido como raiz do servidor");
check(findSptExecutable(jogo, runtime, "server", "linux") === path.join(runtime, "SPT.Server.Linux"), "acha o servidor nativo no Linux");
check(findSptExecutable(jogo, runtime, "launcher", "linux") === path.join(runtime, "SPT.Launcher.Linux"), "acha o launcher nativo no Linux");
check(findSptExecutable(jogo, runtime, "server", "win32") === null, "no Windows o build de Linux não serve");

// --- os dois builds: cada plataforma pega o seu ---
fs.writeFileSync(path.join(runtime, "SPT.Server.exe"), "");
check(findSptExecutable(jogo, runtime, "server", "linux") === path.join(runtime, "SPT.Server.Linux"), "Linux prefere o nativo ao .exe");
check(findSptExecutable(jogo, runtime, "server", "win32") === path.join(runtime, "SPT.Server.exe"), "Windows continua no .exe");

// --- só .exe no Linux (tudo pelo Proton/Wine) ---
fs.rmSync(path.join(runtime, "SPT.Server.Linux"));
check(findSptExecutable(jogo, runtime, "server", "linux") === path.join(runtime, "SPT.Server.exe"), "sem nativo, o Linux usa o .exe");
fs.rmSync(base, { recursive: true, force: true });

// --- como iniciar ---
check(JSON.stringify(comandosLinux("/g/SPT.Server.exe", true)) === JSON.stringify([{ file: "wine", args: ["/g/SPT.Server.exe"], verbatim: false }]), ".exe no Linux vai pelo wine");
const srv = comandosLinux("/g/SPT_Runtime/SPT.Server.Linux", true);
check(srv[0].file === "x-terminal-emulator" && srv[0].args.join(" ") === "-e /g/SPT_Runtime/SPT.Server.Linux", "servidor nativo abre num terminal");
check(srv[srv.length - 1].file === "/g/SPT_Runtime/SPT.Server.Linux" && srv[srv.length - 1].args.length === 0, "sem terminal, roda direto (último recurso)");
check(srv.some((c) => c.file === "gnome-terminal" && c.args[0] === "--"), "gnome-terminal com --");
const lan = comandosLinux("/g/SPT.Launcher.Linux", false);
check(lan.length === 1 && lan[0].file === "/g/SPT.Launcher.Linux", "launcher nativo roda direto (app de janela)");

// --- está aberto? ---
const ps = [
  "ARGS",
  "/usr/lib/systemd/systemd --user",
  "/home/eu/Games/SPT/SPT_Runtime/SPT.Server.Linux",
  "Z:\\home\\eu\\Games\\SPT\\EscapeFromTarkov.exe -token=123",
  "bash"
].join("\n");
check(processoNaLista(ps, "/home/eu/Games/SPT/SPT_Runtime/SPT.Server.Linux"), "acha o servidor nativo rodando");
check(processoNaLista(ps, "EscapeFromTarkov.exe"), "acha o jogo rodando pelo Proton (caminho com \\)");
check(!processoNaLista(ps, "SPT.Launcher.Linux"), "launcher fechado: não acusa");
check(!processoNaLista("/usr/bin/vim notas-SPT.Server.Linux.txt", "SPT.Server.Linux"), "nome no meio de outra palavra não conta");

console.log(falhas === 0 ? "\nTodos os testes de Linux passaram." : `\n${falhas} falha(s).`);
process.exit(falhas === 0 ? 0 : 1);
