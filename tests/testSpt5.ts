/**
 * SPT 5.0: o client dele mudou de lugar (BepInEx/plugins/sptushonka) e de base
 * (IL2CPP com BepInEx 6). Cobre o que isso muda no app:
 *   - o núcleo novo não é mod: não aparece na lista, não desativa, não é removido
 *     nem sobrescrito por um pacote;
 * Os DLLs de tests/fixtures vieram do compilador C# (ver mods.cs lá).
 */
import fs from "fs";
import os from "os";
import path from "path";
import AdmZip from "adm-zip";
import {
  detectSptSemver,
  installModFromArchive,
  isProtectedInstancePath,
  scanMods,
  toggleMod,
  uninstallMod
} from "../electron/modManager";
import { checkInstallation } from "../electron/health";
import type { ModInfo } from "../electron/types";

let falhas = 0;
function check(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : `\n         esperado ${JSON.stringify(want)}\n         obtido   ${JSON.stringify(got)}`}`);
  if (!ok) falhas++;
}

const fixture = (nome: string) => fs.readFileSync(path.join(__dirname, "fixtures", `${nome}.dll`));
const comVersao = (v: string) =>
  Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62), ...["ProductVersion", v].map((t) => Buffer.from(`${t}\0`, "utf16le"))]);

const pastas: string[] = [];
/** Instância com o servidor numa versão e os arquivos pedidos (caminho a partir da raiz do jogo). */
function instancia(versao: string, arquivos: Record<string, Buffer>) {
  const jogo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "spt5-")), "SPT");
  pastas.push(path.dirname(jogo));
  const srv = path.join(jogo, "SPT_Runtime");
  fs.mkdirSync(path.join(srv, "user", "mods"), { recursive: true });
  for (const [rel, b] of Object.entries({ "EscapeFromTarkov.exe": Buffer.from("x"), "SPT_Runtime/SPT.Server.exe": comVersao(versao), ...arquivos })) {
    fs.mkdirSync(path.dirname(path.join(jogo, rel)), { recursive: true });
    fs.writeFileSync(path.join(jogo, rel), b);
  }
  return { jogo, srv };
}
const NUCLEO_5 = {
  "BepInEx/plugins/sptushonka/SPTushonka.Core.dll": comVersao("5.0.0"),
  "BepInEx/plugins/sptushonka/ConfigurationManager/ConfigurationManager.dll": Buffer.from("x"),
  "BepInEx/patchers/sptushonka-prepatch.dll": Buffer.from("prepatch do SPT")
};

(async () => {
  console.log("núcleo do SPT 5");
  {
    const { jogo, srv } = instancia("5.0.0-RELEASE", NUCLEO_5);
    check("versão detectada", detectSptSemver(jogo, srv), "5.0.0");
    check("instalação limpa: lista vazia", scanMods(jogo, srv), []);
    check("instalação limpa: checagem sem nada", checkInstallation(jogo, srv), []);

    const forjado = { id: "sptushonka", name: "sptushonka", originalName: "sptushonka", type: "client", enabled: true } as ModInfo;
    const pasta = path.join(jogo, "BepInEx", "plugins", "sptushonka", "SPTushonka.Core.dll");
    check("não desativa", [toggleMod(jogo, srv, forjado).success, fs.existsSync(pasta)], [false, true]);
    check("não remove", [uninstallMod(jogo, srv, forjado).success, fs.existsSync(pasta)], [false, true]);

    const zip = path.join(path.dirname(jogo), "pacote.zip");
    const z = new AdmZip();
    z.addFile("BepInEx/plugins/sptushonka/SPTushonka.Core.dll", Buffer.from("cópia velha"));
    z.addFile("BepInEx/patchers/sptushonka-prepatch.dll", Buffer.from("cópia velha"));
    z.addFile("BepInEx/plugins/MeuMod/Client50.dll", fixture("Client50"));
    z.writeZip(zip);
    const r = await installModFromArchive(jogo, srv, zip);
    const conteudo = (rel: string) => fs.readFileSync(path.join(jogo, rel));
    check("pacote que traz o núcleo junto: instala só o mod", [r.success, scanMods(jogo, srv).map((m) => m.id)], [true, ["MeuMod"]]);
    check(
      "e não sobrescreve nada do SPT",
      Object.entries(NUCLEO_5).map(([rel, b]) => conteudo(rel).equals(b)),
      [true, true, true]
    );
    const mod = scanMods(jogo, srv)[0];
    check("remover o mod deixa o prepatcher do SPT", [uninstallMod(jogo, srv, mod).success, fs.existsSync(path.join(jogo, "BepInEx/patchers/sptushonka-prepatch.dll"))], [true, true]);
    check(
      "caminhos protegidos: 4.x e 5.x, sem pegar mod parecido",
      ["BepInEx/plugins/sptushonka/x.dll", "BepInEx\\plugins\\spt\\x.dll", "bepinex/patchers/SPT-Prepatch.dll", "BepInEx/plugins/sptushonka-extra/x.dll", "BepInEx/patchers/Mod.dll"].map(isProtectedInstancePath),
      [true, true, true, false, false]
    );
  }

  console.log("\n5.0 extraído por cima do 4.1");
  {
    const velho = { "BepInEx/plugins/spt/spt-core.dll": comVersao("4.1.7") };
    const dois = instancia("5.0.0", { ...NUCLEO_5, ...velho });
    check("o client antigo que sobrou não é problema", checkInstallation(dois.jogo, dois.srv), []);
    const so = instancia("5.0.0", velho);
    check("só o antigo é", checkInstallation(so.jogo, so.srv).map((p) => [p.kind, p.params.core, p.params.server]), [["spt-core-mismatch", "4.1.7", "5.0.0"]]);
  }

  for (const p of pastas) fs.rmSync(p, { recursive: true, force: true });
  console.log(falhas ? `\n${falhas} FALHARAM` : "\nSPT 5 OK");
  process.exit(falhas ? 1 : 0);
})();
