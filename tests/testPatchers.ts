// Prepatcher de servidor (user/patchers/<GUID>) ao remover um mod: o caso do
// ISB Special Forces (urmom2221). O servidor do SPT 4 percorre toda pasta de
// user/patchers e cai se uma delas não tiver .json, então a pasta não pode
// ficar pra trás vazia.
import fs from "fs";
import os from "os";
import path from "path";
import AdmZip from "adm-zip";
import { installModFromArchive, uninstallMod, scanMods, podarPastasVazias, removerPatcherDoServidor } from "../electron/modManager";
import { checkInstallation, repairProblem } from "../electron/health";

let falhas = 0;
function check(cond: boolean, msg: string) {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${msg}`);
  if (!cond) falhas++;
}

const u16 = (...textos: string[]) => Buffer.concat(textos.map((t) => Buffer.concat([Buffer.from(t, "utf16le"), Buffer.from([0, 0])])));
function dllServidor(guid: string, versao: string): Buffer {
  return Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62), u16("ModMetadata", "ModGuid = ", ", Name = ", ", Version = ", ", SptVersion = ", guid, "Nome", versao, "~4.1.0")]);
}

const GUID = "com.samc137.isbspecialforces";

function novaInstancia() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "patchers-"));
  const jogo = path.join(base, "SPT");
  const server = path.join(jogo, "SPT_Runtime");
  fs.mkdirSync(path.join(jogo, "BepInEx", "plugins"), { recursive: true });
  fs.writeFileSync(path.join(jogo, "EscapeFromTarkov.exe"), "");
  fs.mkdirSync(path.join(server, "user", "mods"), { recursive: true });
  fs.writeFileSync(path.join(server, "SPT.Server.exe"), "");
  return { base, jogo, server };
}

(async () => {
  // --- 1. instalado pelo app, com o mesmo layout do arquivo do ISB ---
  {
    const { base, jogo, server } = novaInstancia();
    const arq = path.join(base, "ISB-SpecialForces-v2.0.4.zip");
    const z = new AdmZip();
    z.addFile("SPT_Runtime/user/mods/ISB-SpecialForces/ISBSpecialForces.dll", dllServidor(GUID, "2.0.4"));
    z.addFile("SPT_Runtime/user/mods/ISB-SpecialForces/EnumExtensions/com.samc137.isbspecialforces/ISBEnums.json", Buffer.from("{}"));
    z.addFile("SPT_Runtime/user/patchers/com.samc137.isbspecialforces/ISBEnums.json", Buffer.from("{}"));
    z.writeZip(arq);
    const r = await installModFromArchive(jogo, server, arq);
    check(r.success, `instala o pacote do ISB (${r.message})`);
    const patcher = path.join(server, "user", "patchers", GUID);
    check(fs.existsSync(path.join(patcher, "ISBEnums.json")), "prepatcher vai pra SPT_Runtime/user/patchers/<GUID>");

    const mod = scanMods(jogo, server).find((m) => m.id === "ISB-SpecialForces");
    check(!!mod, "mod aparece na lista");
    const u = uninstallMod(jogo, server, mod!);
    check(u.success, `remove o mod (${u.message})`);
    check(!fs.existsSync(patcher), "a pasta user/patchers/<GUID> sai junto (não fica vazia)");
    check(fs.existsSync(path.join(server, "user", "patchers")), "a pasta user/patchers em si fica");
    check(checkInstallation(jogo, server).every((p) => p.kind !== "empty-patcher"), "checagem não acha prepatcher vazio");
    fs.rmSync(base, { recursive: true, force: true });
  }

  // --- 1b. mesmo pacote, mas sem GUID legível no DLL: só o manifesto resolve ---
  {
    const { base, jogo, server } = novaInstancia();
    const arq = path.join(base, "ISB.zip");
    const z = new AdmZip();
    z.addFile("SPT_Runtime/user/mods/ISB-SpecialForces/ISBSpecialForces.dll", Buffer.concat([Buffer.from("MZ"), Buffer.alloc(200)]));
    z.addFile("SPT_Runtime/user/patchers/com.samc137.isbspecialforces/ISBEnums.json", Buffer.from("{}"));
    z.writeZip(arq);
    await installModFromArchive(jogo, server, arq);
    const mod = scanMods(jogo, server).find((m) => m.id === "ISB-SpecialForces")!;
    const u = uninstallMod(jogo, server, mod);
    check(/1 file/.test(u.message), `arquivo solto do pacote sai pelo manifesto (${u.message})`);
    check(!fs.existsSync(path.join(server, "user", "patchers", GUID)), "e a pasta que ficou vazia sai também (era o bug)");
    fs.rmSync(base, { recursive: true, force: true });
  }

  // --- 2. instalado à mão (sem manifesto): o GUID do DLL acha o prepatcher ---
  {
    const { base, jogo, server } = novaInstancia();
    const pasta = path.join(server, "user", "mods", "ISB-SpecialForces");
    fs.mkdirSync(pasta, { recursive: true });
    fs.writeFileSync(path.join(pasta, "ISBSpecialForces.dll"), dllServidor(GUID, "2.0.4"));
    const patcher = path.join(server, "user", "patchers", GUID);
    fs.mkdirSync(patcher, { recursive: true });
    fs.writeFileSync(path.join(patcher, "ISBEnums.json"), "{}");
    const outro = path.join(server, "user", "patchers", "com.outro.mod");
    fs.mkdirSync(outro, { recursive: true });
    fs.writeFileSync(path.join(outro, "Enums.json"), "{}");

    const mod = scanMods(jogo, server).find((m) => m.id === "ISB-SpecialForces")!;
    check(mod?.installedManually === true, "mod manual reconhecido");
    uninstallMod(jogo, server, mod);
    check(!fs.existsSync(patcher), "mod manual: prepatcher com o GUID do DLL sai junto");
    check(fs.existsSync(path.join(outro, "Enums.json")), "prepatcher de outro mod fica");

    // Outra pasta com o mesmo GUID (cópia antiga desativada): o prepatcher é dela também.
    const copia = path.join(server, "user", "mods.disabled", "ISB-Velho");
    fs.mkdirSync(copia, { recursive: true });
    fs.writeFileSync(path.join(copia, "ISBSpecialForces.dll"), dllServidor(GUID, "2.0.3"));
    fs.mkdirSync(patcher, { recursive: true });
    fs.writeFileSync(path.join(patcher, "ISBEnums.json"), "{}");
    check(removerPatcherDoServidor(server, GUID) === 0 && fs.existsSync(patcher), "não remove se outra pasta declara o mesmo GUID");
    check(removerPatcherDoServidor(server, "../../evil") === 0, "GUID com caminho é recusado");
    fs.rmSync(base, { recursive: true, force: true });
  }

  // --- 3. quem já está com a pasta vazia: a checagem acha e corrige ---
  {
    const { base, jogo, server } = novaInstancia();
    const vazia = path.join(server, "user", "patchers", GUID);
    fs.mkdirSync(vazia, { recursive: true });
    const comLixo = path.join(server, "user", "patchers", "com.x.lixo");
    fs.mkdirSync(comLixo, { recursive: true });
    fs.writeFileSync(path.join(comLixo, "leia-me.txt"), "x");
    const boa = path.join(server, "user", "patchers", "com.x.bom");
    fs.mkdirSync(boa, { recursive: true });
    fs.writeFileSync(path.join(boa, "Enums.json"), "{}");

    const rapida = checkInstallation(jogo, server, { rapida: true }).filter((p) => p.kind === "empty-patcher");
    check(rapida.length === 2, "checagem rápida (ao abrir) acha as 2 pastas sem .json");
    check(rapida.every((p) => p.severity === "error"), "é erro (derruba o servidor)");
    check(rapida.some((p) => p.params.name === GUID), "nomeia o GUID");
    for (const p of rapida) check(repairProblem(jogo, server, p.id).success, `corrige ${p.params.name}`);
    check(!fs.existsSync(vazia), "pasta vazia apagada");
    check(!fs.existsSync(comLixo), "pasta com outro arquivo sai do lugar (quarentena)");
    check(fs.existsSync(path.join(boa, "Enums.json")), "prepatcher válido intocado");
    fs.rmSync(base, { recursive: true, force: true });
  }

  // --- 4. poda de pastas vazias ---
  {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "poda-"));
    const fundo = path.join(base, "user", "patchers", "g", "a", "b");
    fs.mkdirSync(fundo, { recursive: true });
    podarPastasVazias(fundo, [base]);
    check(!fs.existsSync(path.join(base, "user", "patchers", "g")), "sobe apagando as vazias");
    check(fs.existsSync(path.join(base, "user", "patchers")), "para em dois níveis (user/patchers fica)");
    fs.mkdirSync(path.join(base, "user", "patchers", "h"), { recursive: true });
    fs.writeFileSync(path.join(base, "user", "patchers", "h", "x.json"), "{}");
    fs.mkdirSync(path.join(base, "user", "patchers", "h", "sub"));
    podarPastasVazias(path.join(base, "user", "patchers", "h", "sub"), [base]);
    check(fs.existsSync(path.join(base, "user", "patchers", "h", "x.json")), "para na primeira pasta com conteúdo");
    podarPastasVazias(path.join(os.tmpdir()), [base]);
    check(fs.existsSync(os.tmpdir()), "fora da instância não mexe");
    fs.rmSync(base, { recursive: true, force: true });
  }

  console.log(falhas === 0 ? "\nTodos os testes de prepatcher passaram." : `\n${falhas} falha(s).`);
  process.exit(falhas === 0 ? 0 : 1);
})();
