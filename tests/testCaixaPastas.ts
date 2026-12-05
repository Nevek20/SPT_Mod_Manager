/**
 * Maiúsculas e minúsculas nas pastas de um arquivo de mod. No Linux
 * "bepinex/Plugins" e "BepInEx/plugins" são pastas diferentes: sem normalizar,
 * o mod criaria uma pasta paralela que o jogo nunca lê.
 */
import fs from "fs";
import os from "os";
import path from "path";
import AdmZip from "adm-zip";
import { _normalizarCaixaDasPastas as normalizar, installModFromArchive } from "../electron/modManager";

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

/** Monta uma árvore: caminho → conteúdo. */
function monta(arquivos: Record<string, string>): string {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), "caixa-"));
  for (const [c, conteudo] of Object.entries(arquivos)) {
    fs.mkdirSync(path.dirname(path.join(raiz, c)), { recursive: true });
    fs.writeFileSync(path.join(raiz, c), conteudo);
  }
  return raiz;
}

function lista(raiz: string, rel = ""): string[] {
  const saida: string[] = [];
  for (const e of fs.readdirSync(path.join(raiz, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) saida.push(...lista(raiz, r));
    else saida.push(r);
  }
  return saida.sort();
}

(async () => {
  console.log("\nnormalização no linux");
  {
    const r = monta({ "bepinex/Plugins/CaseMod/CaseMod.dll": "x", "User/Mods/CaseSrv/package.json": "{}" });
    normalizar(r, "linux");
    check("bepinex/Plugins e User/Mods viram os nomes canônicos", lista(r), [
      "BepInEx/plugins/CaseMod/CaseMod.dll",
      "user/mods/CaseSrv/package.json"
    ]);
  }
  {
    const r = monta({ "BepInEx/plugins/A.dll": "a", "bepinex/plugins/B.dll": "b" });
    normalizar(r, "linux");
    check("BepInEx e bepinex juntos se fundem", lista(r), ["BepInEx/plugins/A.dll", "BepInEx/plugins/B.dll"]);
  }
  {
    const r = monta({ "BepInEx/plugins/X.dll": "canon", "bepinex/plugins/X.dll": "variant" });
    normalizar(r, "linux");
    check("conflito: só um arquivo fica", lista(r), ["BepInEx/plugins/X.dll"]);
    check("conflito: ganha o canônico", fs.readFileSync(path.join(r, "BepInEx/plugins/X.dll"), "utf8"), "canon");
  }
  {
    const r = monta({ "BepInEx/plugins/MyMod/Config/a.cfg": "x" });
    normalizar(r, "linux");
    check("pasta dentro do mod não é tocada", lista(r), ["BepInEx/plugins/MyMod/Config/a.cfg"]);
  }
  {
    const r = monta({ "bepinex/Plugins/A.dll": "x" });
    normalizar(r, "win32");
    check("windows não mexe", lista(r), ["bepinex/Plugins/A.dll"]);
  }

  console.log("\ninstalação de ponta a ponta");
  if (process.platform !== "linux") {
    console.log("  skip (não-linux)");
  } else {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "caixa-inst-"));
    const raiz = path.join(tmp, "spt");
    fs.mkdirSync(path.join(raiz, "BepInEx", "plugins"), { recursive: true });
    fs.mkdirSync(path.join(raiz, "user", "mods"), { recursive: true });
    const arquivo = path.join(tmp, "CaseMod.zip");
    const zip = new AdmZip();
    zip.addFile("bepinex/plugins/CaseMod/CaseMod.dll", Buffer.from("dll"));
    zip.addFile("User/mods/CaseSrv/package.json", Buffer.from('{"name":"CaseSrv","version":"1.0.0"}'));
    zip.writeZip(arquivo);
    const r = await installModFromArchive(raiz, raiz, arquivo);
    check("instalou", r.success, true);
    check("client no BepInEx/plugins", fs.existsSync(path.join(raiz, "BepInEx/plugins/CaseMod/CaseMod.dll")), true);
    check("server no user/mods", fs.existsSync(path.join(raiz, "user/mods/CaseSrv/package.json")), true);
    check("sem bepinex paralelo", fs.existsSync(path.join(raiz, "bepinex")), false);
    check("sem User paralelo", fs.existsSync(path.join(raiz, "User")), false);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\n${ok} ok, ${fail} falhas\n`);
  process.exit(fail ? 1 : 0);
})();
