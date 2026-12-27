// SAIN 4.5.1: a parte de servidor tem o record de metadata com outro nome
// ("SAINServermodMetadata") e DLLs ajudantes sem BepInEx. Numa instalação
// limpa, a checagem da instalação dizia "mod de client na pasta do servidor".
import fs from "fs";
import os from "os";
import path from "path";
import { parseModMetadataFromStrings, scanMods } from "../electron/modManager";
import { checkInstallation, ladoDoMod, referenciasDoDll } from "../electron/health";

let falhas = 0;
function check(cond: boolean, msg: string) {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${msg}`);
  if (!cond) falhas++;
}

const u16 = (...t: string[]) => Buffer.concat(t.map((x) => Buffer.concat([Buffer.from(x, "utf16le"), Buffer.from([0, 0])])));
const ascii = (...t: string[]) => Buffer.concat(t.map((x) => Buffer.concat([Buffer.from(x, "latin1"), Buffer.from([0])])));
const pe = (...partes: Buffer[]) => Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62), ...partes]);

const ROTULOS = ["ModGuid = ", ", Name = ", ", Author = ", ", Contributors = ", ", Version = ", ", SptVersion = ", ", Incompatibilities = ", ", ModDependencies = ", ", Url = ", ", IsBundleMod = ", ", License = "];

// --- 1. record com nome próprio ---
const meta = parseModMetadataFromStrings(["Name", "Value", "SAINServermodMetadata", " { ", ...ROTULOS, "me.sol.sain", "SAIN", "Solarint", "4.5.1", "~4.1.3", "https://github.com/ArchangelWTF/SAIN", "MIT"], [], "server");
check(meta.guid === "me.sol.sain", `GUID lido de record com outro nome (${meta.guid})`);
check(meta.version === "4.5.1" && meta.sptVersion === "~4.1.3", "versão e faixa de SPT lidas");
check(parseModMetadataFromStrings(["Algo", "Outra coisa", "1.0.0"], [], "server").guid === undefined, "sem rótulo ModGuid: nada");

// --- 2. lado do mod pelas referências ---
const base = fs.mkdtempSync(path.join(os.tmpdir(), "sain-"));
const jogo = path.join(base, "SPT");
const server = path.join(jogo, "SPT_Runtime");
fs.mkdirSync(path.join(jogo, "BepInEx", "plugins", "SAIN"), { recursive: true });
fs.writeFileSync(path.join(jogo, "EscapeFromTarkov.exe"), "");
const srvMod = path.join(server, "user", "mods", "Solarint-SAIN-ServerMod");
fs.mkdirSync(srvMod, { recursive: true });
fs.writeFileSync(path.join(server, "SPT.Server.exe"), "");
// DLL principal: metadata com outro nome + referência ao servidor.
fs.writeFileSync(path.join(srvMod, "SAINServerMod.dll"), pe(u16("SAINServermodMetadata", " { ", ...ROTULOS, "me.sol.sain", "SAIN", "Solarint", "4.5.1", "~4.1.3"), ascii("SPTarkov.Server.Core", "SPTarkov.DI")));
// Ajudantes: só atributos genéricos de assembly (parecem BepInPlugin pro leitor antigo).
fs.writeFileSync(path.join(srvMod, "SAIN.ServerInterop.dll"), pe(ascii("SAIN.ServerInterop", "Release", "4.5.1.0")));
fs.writeFileSync(path.join(srvMod, "SAIN.Preset.Shared.dll"), pe(ascii("SAIN.Preset.Shared", "Release", "4.5.1.0")));
// Metade client de verdade.
fs.writeFileSync(path.join(jogo, "BepInEx", "plugins", "SAIN", "SAIN.dll"), pe(ascii("BepInEx", "BepInPlugin", "me.sol.sain", "SAIN", "4.5.1")));

// Ajudante na pasta do client também, e antes do SAIN.dll em ordem alfabética.
fs.writeFileSync(path.join(jogo, "BepInEx", "plugins", "SAIN", "SAIN.Preset.Shared.dll"), pe(ascii("SAIN.Preset.Shared", "Release", "4.5.1.0")));
const lista = scanMods(jogo, server);
const cli = lista.find((m) => m.type === "client" && m.id === "SAIN");
const srv = lista.find((m) => m.type === "server" && m.id === "Solarint-SAIN-ServerMod");
check(cli?.guid === "me.sol.sain" && cli?.version === "4.5.1", `lista: client do SAIN lido do SAIN.dll, não do ajudante (${cli?.guid} ${cli?.version})`);
check(srv?.guid === "me.sol.sain" && srv?.version === "4.5.1", `lista: servidor do SAIN com GUID e versão (${srv?.guid} ${srv?.version})`);

check(ladoDoMod(srvMod) === "server", "parte de servidor do SAIN é servidor");
check(ladoDoMod(path.join(jogo, "BepInEx", "plugins", "SAIN")) === "client", "parte de client do SAIN é client");
check(ladoDoMod(path.join(srvMod, "SAIN.ServerInterop.dll")) === "unknown", "ajudante sozinho (sem BepInEx nem servidor): desconhecido, nada se move");
check(referenciasDoDll(path.join(jogo, "BepInEx", "plugins", "SAIN", "SAIN.dll")).client, "BepInEx nas referências = client");

const problemas = checkInstallation(jogo, server);
check(!problemas.some((p) => p.kind === "client-in-server-folder" || p.kind === "server-in-client-folder"), `instalação limpa do SAIN: nenhum problema de lado (${problemas.map((p) => p.kind).join(", ") || "nenhum"})`);

// Mod de client de verdade na pasta do servidor continua sendo pego.
const errado = path.join(server, "user", "mods", "ClientPerdido");
fs.mkdirSync(errado);
fs.writeFileSync(path.join(errado, "ClientPerdido.dll"), pe(ascii("BepInEx", "BepInPlugin", "com.x.perdido", "Perdido", "1.0.0")));
check(checkInstallation(jogo, server).some((p) => p.kind === "client-in-server-folder" && p.params.name === "ClientPerdido"), "client de verdade na pasta do servidor ainda é detectado");

fs.rmSync(base, { recursive: true, force: true });
console.log(falhas === 0 ? "\nTodos os testes do SAIN passaram." : `\n${falhas} falha(s).`);
process.exit(falhas === 0 ? 0 : 1);
