/**
 * Instalação do SPT para Linux (SPT Installer oficial): o client fica na raiz do
 * jogo e o servidor em SPT_Runtime, como no Windows — mas os executáveis são
 * SPT.Server.Linux / SPT.Launcher.Linux, e numa instalação "limpa" não há .exe.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resolveSptInstance, findSptExecutable, detectSptSemver, candidatosExecutavel } from "../electron/modManager";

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

const B = fs.mkdtempSync(path.join(os.tmpdir(), "lx-"));
const mk = (p: string) => fs.mkdirSync(path.join(B, p), { recursive: true });
const tk = (p: string, conteudo: string | Buffer = "") => fs.writeFileSync(path.join(B, p), conteudo);
const rel = (abs: string | null) => (abs === null ? null : abs.slice(B.length).replace(/\\/g, "/") || "/");
const res = (p: string) => {
  const r = resolveSptInstance(path.join(B, p))?.instance;
  if (!r) return null;
  return { client: rel(r.clientRoot), server: rel(r.serverRoot), split: r.split };
};

/** Par chave/valor como o VS_VERSIONINFO grava (ver testPeVersion.ts). */
function entry(key: string, value: string): Buffer {
  const k = Buffer.from(key + "\0", "utf16le");
  const padding = Buffer.alloc((4 - (k.length % 4)) % 4);
  const v = Buffer.from(value + "\0", "utf16le");
  return Buffer.concat([k, padding, v]);
}
const pe = (versao: string) => Buffer.concat([Buffer.alloc(2048, 0x4d), entry("ProductVersion", versao), Buffer.alloc(512, 0x90)]);

console.log("\ncandidatos por plataforma");
check("linux: servidor", candidatosExecutavel("server", "linux"), ["SPT.Server.Linux"]);
check("linux: launcher", candidatosExecutavel("launcher", "linux"), ["SPT.Launcher.Linux"]);
check("windows: servidor", candidatosExecutavel("server", "win32"), ["SPT.Server.exe", "Aki.Server.exe"]);
check("windows: launcher", candidatosExecutavel("launcher", "win32"), ["SPT.Launcher.exe", "Aki.Launcher.exe"]);

console.log("\ndetecção da instância linux sem .exe");
mk("lx/BepInEx/plugins");
tk("lx/EscapeFromTarkov.exe");
mk("lx/SPT_Runtime/user/mods");
tk("lx/SPT_Runtime/SPT.Server.Linux");
tk("lx/SPT_Runtime/SPT.Launcher.Linux");
check("linux puro: raiz escolhida", res("lx"), { client: "/lx", server: "/lx/SPT_Runtime", split: true });
check("linux puro: escolheu SPT_Runtime", res("lx/SPT_Runtime"), { client: "/lx", server: "/lx/SPT_Runtime", split: true });

console.log("\nexecutável escolhido conforme a plataforma");
mk("both/BepInEx/plugins");
tk("both/EscapeFromTarkov.exe");
mk("both/SPT_Runtime/user/mods");
for (const f of ["SPT.Server.exe", "SPT.Server.Linux", "SPT.Launcher.exe", "SPT.Launcher.Linux"]) tk(`both/SPT_Runtime/${f}`);
const both = path.join(B, "both");
const bothRt = path.join(both, "SPT_Runtime");
check("linux: servidor .Linux", rel(findSptExecutable(both, bothRt, "server", "linux")), "/both/SPT_Runtime/SPT.Server.Linux");
check("windows: servidor .exe", rel(findSptExecutable(both, bothRt, "server", "win32")), "/both/SPT_Runtime/SPT.Server.exe");
check("linux: launcher .Linux", rel(findSptExecutable(both, bothRt, "launcher", "linux")), "/both/SPT_Runtime/SPT.Launcher.Linux");
check("windows: launcher .exe", rel(findSptExecutable(both, bothRt, "launcher", "win32")), "/both/SPT_Runtime/SPT.Launcher.exe");

mk("win/BepInEx/plugins");
mk("win/SPT_Runtime/user/mods");
tk("win/SPT_Runtime/SPT.Server.exe");
check(
  "linux não usa o .exe como plano B",
  findSptExecutable(path.join(B, "win"), path.join(B, "win/SPT_Runtime"), "server", "linux"),
  null
);

console.log("\nversão do SPT pela dll do servidor linux");
const V = "4.1.6-RELEASE+731d7a2.20260918";
tk("lx/SPT_Runtime/SPT.Server.Linux.dll", pe(V));
mk("ref/SPT_Runtime/user");
tk("ref/SPT_Runtime/SPT.Server.exe", pe(V));
const lx = path.join(B, "lx");
const daDll = detectSptSemver(lx, path.join(lx, "SPT_Runtime"), "linux");
const doExe = detectSptSemver(path.join(B, "ref"), path.join(B, "ref/SPT_Runtime"));
check("achou a versão", daDll !== undefined, true);
check("igual à lida do .exe", daDll, doExe);


console.log("\nwindows continua lendo só o .exe");
mk("sodll/SPT_Runtime/user");
tk("sodll/SPT_Runtime/SPT.Server.Linux.dll", pe(V));
tk("sodll/SPT_Runtime/SPT.Server.dll", pe(V));
const sodll = path.join(B, "sodll");
check("windows ignora as dll", detectSptSemver(sodll, path.join(sodll, "SPT_Runtime"), "win32"), undefined);

console.log(`\n${ok} ok, ${fail} falhas\n`);
fs.rmSync(B, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
