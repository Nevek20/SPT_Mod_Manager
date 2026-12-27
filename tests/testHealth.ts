/**
 * Verificar e reparar a instalação (electron/health.ts).
 * Monta uma instância dividida (jogo + SPT_Runtime) com um problema de cada
 * tipo, confere que a checagem acha, que o conserto faz o certo e que nada é
 * apagado sem passar pela quarentena (fora os restos temporários do app).
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { checkInstallation, repairProblem, listQuarantine, restoreQuarantine, emptyQuarantine, ladoDoMod } from "../electron/health";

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

// ---- DLLs e executáveis falsos, no formato que os leitores do app entendem ----
const u16 = (...textos: string[]) => Buffer.concat(textos.map((t) => Buffer.concat([Buffer.from(t, "utf16le"), Buffer.from([0, 0])])));
/** DLL de servidor: bloco ModMetadata em UTF-16 (heap #US). */
function dllServidor(guid: string, versao: string): Buffer {
  return Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62), u16("ModMetadata", "ModGuid = ", ", Name = ", ", Version = ", ", SptVersion = ", guid, "Nome", versao, "~4.1.0")]);
}
/** DLL de client: [BepInPlugin(guid, nome, versão)] no heap #Blob, e a referência
 *  ao assembly do BepInEx no #Strings, que todo plugin de verdade tem. */
function dllCliente(guid: string, versao: string): Buffer {
  const ser = (t: string) => Buffer.concat([Buffer.from([t.length]), Buffer.from(t, "latin1")]);
  return Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62), Buffer.from("BepInEx\0BepInPlugin\0", "latin1"), Buffer.from([0, 0, 1, 0]), ser(guid), ser("Nome"), ser(versao), Buffer.from([0, 0])]);
}
/** Executável/DLL com versão no recurso de versão (ProductVersion). */
const peComVersao = (v: string) => Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62), u16("ProductVersion", v)]);

function escreve(p: string, conteudo: Buffer | string = "x") {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, conteudo);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "saude-"));
const jogo = path.join(tmp, "SPT");
const srv = path.join(jogo, "SPT_Runtime");
const mods = path.join(srv, "user", "mods");
const modsOff = path.join(srv, "user", "mods.disabled");
const plugins = path.join(jogo, "BepInEx", "plugins");
escreve(path.join(jogo, "EscapeFromTarkov.exe"));
escreve(path.join(srv, "SPT.Server.exe"), peComVersao("4.1.6-RELEASE"));
fs.mkdirSync(mods, { recursive: true });
fs.mkdirSync(plugins, { recursive: true });

// 1. user/mods fantasma na raiz do jogo
escreve(path.join(jogo, "user", "mods", "Fantasma", "Fantasma.dll"), dllServidor("com.x.fantasma", "1.0.0"));
// 2. mesmo mod ativo e desativado
escreve(path.join(mods, "Duplo", "Duplo.dll"), dllServidor("com.x.duplo", "2.0.0"));
escreve(path.join(modsOff, "Duplo", "Duplo.dll"), dllServidor("com.x.duplo", "1.0.0"));
// 3. zip extraído com uma pasta a mais
escreve(path.join(mods, "Embrulho", "user", "mods", "Real", "Real.dll"), dllServidor("com.x.real", "1.0.0"));
// 4. pacote extraído inteiro em plugins: a metade servidor nunca carrega
escreve(path.join(plugins, "Pacote", "Pacote.Client.dll"), dllCliente("com.x.pacote", "1.0.0"));
escreve(path.join(plugins, "Pacote", "user", "mods", "PacoteServer", "PacoteServer.dll"), dllServidor("com.x.pacote.server", "1.0.0"));
// 5. restos do app: um velho, um recente (instalação em andamento)
escreve(path.join(jogo, ".tmp-forge-download-velho", "a.zip"));
escreve(path.join(jogo, ".tmp-mod-extract-novo", "a.dll"));
const onzeMinutos = Date.now() - 11 * 60 * 1000;
fs.utimesSync(path.join(jogo, ".tmp-forge-download-velho"), onzeMinutos / 1000, onzeMinutos / 1000);
// 6. mod de client na pasta de servidor
escreve(path.join(mods, "SoCliente", "SoCliente.dll"), dllCliente("com.x.socliente", "1.0.0"));
// 7. mod de servidor solto em plugins
escreve(path.join(plugins, "SoServidor.dll"), dllServidor("com.x.soservidor", "1.0.0"));
// 8. duas pastas do mesmo mod, versões diferentes
escreve(path.join(mods, "Armory", "Armory.dll"), dllServidor("com.wtt.armory", "3.0.0"));
escreve(path.join(mods, "Armory-old", "Armory.dll"), dllServidor("com.wtt.armory", "2.0.5"));
// 9. spt-core.dll de outra versão
escreve(path.join(plugins, "spt", "spt-core.dll"), peComVersao("4.1.5"));
// Mod certo, que não pode ser mexido
escreve(path.join(mods, "Certo", "Certo.dll"), dllServidor("com.x.certo", "1.0.0"));
escreve(path.join(plugins, "CertoCliente.dll"), dllCliente("com.x.certocliente", "1.0.0"));

const tipos = (ps: { kind: string }[]) => ps.map((p) => p.kind).sort();
const achar = (kind: string, trecho = "") => checkInstallation(jogo, srv).find((p) => p.kind === kind && p.id.includes(trecho));

console.log("\nlado do mod");
check("DLL com ModMetadata é de servidor", ladoDoMod(path.join(mods, "Certo")), "server");
check("DLL com BepInPlugin é de client", ladoDoMod(path.join(plugins, "CertoCliente.dll")), "client");

console.log("\nchecagem rápida (a da abertura): sem ler DLL");
check("acha o que dá pra ver listando pasta", tipos(checkInstallation(jogo, srv, { rapida: true })), [
  "duplicate-folders",
  "ghost-user-mods",
  "leftover-temp",
  "nested-too-deep",
  "nested-too-deep"
]);

console.log("\nchecagem completa");
const todos = checkInstallation(jogo, srv);
check("acha todos os tipos", [...new Set(tipos(todos))], [
  "client-in-server-folder",
  "duplicate-folders",
  "duplicate-guid",
  "ghost-user-mods",
  "leftover-temp",
  "nested-too-deep",
  "server-in-client-folder",
  "spt-core-mismatch"
]);
check("resto recente fica de fora (pode ser instalação em andamento)", todos.some((p) => p.id.includes(".tmp-mod-extract-novo")), false);
check("mod certo não aparece", todos.some((p) => p.paths.some((x) => x.includes("Certo"))), false);
check("spt-core diz as duas versões", achar("spt-core-mismatch")?.params, { core: "4.1.5", server: "4.1.6" });
check("spt-core não tem conserto automático", achar("spt-core-mismatch")?.acoes, undefined);
check("duplicata de GUID aponta a versão velha", achar("duplicate-guid")?.params.older, "Armory-old");

console.log("\nconsertos");
check("fantasma: move pro user/mods do servidor", repairProblem(jogo, srv, achar("ghost-user-mods")!.id).success, true);
check("  chegou", fs.existsSync(path.join(mods, "Fantasma", "Fantasma.dll")), true);

repairProblem(jogo, srv, achar("duplicate-folders")!.id);
check("duplicado: a cópia ativa fica", fs.existsSync(path.join(mods, "Duplo", "Duplo.dll")), true);
check("  a desativada sai", fs.existsSync(path.join(modsOff, "Duplo")), false);

repairProblem(jogo, srv, achar("nested-too-deep", "Embrulho")!.id);
check("aninhado: o mod de verdade sobe", fs.existsSync(path.join(mods, "Real", "Real.dll")), true);
check("  e o embrulho vazio some", fs.existsSync(path.join(mods, "Embrulho")), false);

repairProblem(jogo, srv, achar("nested-too-deep", "Pacote")!.id);
check("pacote em plugins: a metade servidor vai pro servidor", fs.existsSync(path.join(mods, "PacoteServer", "PacoteServer.dll")), true);
check("  e a metade client continua onde estava", fs.existsSync(path.join(plugins, "Pacote", "Pacote.Client.dll")), true);

repairProblem(jogo, srv, achar("client-in-server-folder")!.id);
check("client na pasta de servidor vai pra plugins", fs.existsSync(path.join(plugins, "SoCliente", "SoCliente.dll")), true);

repairProblem(jogo, srv, achar("server-in-client-folder")!.id);
check("DLL de servidor solta ganha pasta própria em user/mods", fs.existsSync(path.join(mods, "SoServidor", "SoServidor.dll")), true);

repairProblem(jogo, srv, achar("duplicate-guid")!.id);
check("GUID duplicado: a versão velha sai", fs.existsSync(path.join(mods, "Armory-old")), false);
check("  a nova fica", fs.existsSync(path.join(mods, "Armory", "Armory.dll")), true);

repairProblem(jogo, srv, achar("leftover-temp")!.id);
check("resto velho do app é apagado", fs.existsSync(path.join(jogo, ".tmp-forge-download-velho")), false);

check("sobra só o spt-core (que não tem conserto)", tipos(checkInstallation(jogo, srv)), ["spt-core-mismatch"]);

console.log("\nquarentena");
const itens = listQuarantine(jogo);
check("o que saiu está lá, com a origem", itens.map((i) => i.originalRel).sort(), ["SPT_Runtime/user/mods.disabled/Duplo", "SPT_Runtime/user/mods/Armory-old"]);
const duplo = itens.find((i) => i.name === "Duplo")!;
check("restaura pro lugar de antes", restoreQuarantine(jogo, duplo.id).success, true);
check("  voltou", fs.existsSync(path.join(modsOff, "Duplo", "Duplo.dll")), true);
escreve(path.join(mods, "Armory-old", "novo.txt"));
const armory = listQuarantine(jogo).find((i) => i.name === "Armory-old")!;
check("não restaura por cima de algo que já está lá", restoreQuarantine(jogo, armory.id).success, false);
check("esvaziar apaga de vez", emptyQuarantine(jogo).removed, 1);
check("quarentena vazia", listQuarantine(jogo), []);

console.log("\nsegurança");
check("id que não existe não faz nada", repairProblem(jogo, srv, "ghost-user-mods:../../../etc").success, false);
check("problema sem conserto não faz nada", repairProblem(jogo, srv, "spt-core-mismatch").success, false);

console.log(`\n${ok} ok, ${fail} falhas\n`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
