/**
 * O mesmo mod na pasta ativa E na desativada (relato do Borisott, 0.8.1):
 * um desativar em massa parou no meio, ele moveu pastas na mão, a lista
 * mostrou cada mod de servidor duas vezes, e remover as cópias desativadas
 * apagou também as ativas.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { scanMods, toggleMod, uninstallMod } from "../electron/modManager";
import { metaFile } from "./metaFile";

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "duplicado-"));
const raiz = path.join(tmp, "spt");
const ativos = path.join(raiz, "user", "mods");
const desativados = path.join(raiz, "user", "mods.disabled");
const plugins = path.join(raiz, "BepInEx", "plugins");
for (const d of [ativos, desativados, plugins]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(raiz, "SPT.Server.exe"), "");

// Pacote instalado pelo app: metade servidor + metade cliente, mesma página do catálogo.
fs.mkdirSync(path.join(ativos, "ModA"));
fs.writeFileSync(path.join(ativos, "ModA", "package.json"), JSON.stringify({ name: "ModA", version: "1.0.0" }));
fs.writeFileSync(path.join(plugins, "ModA.dll"), "x");
const entrada = { installedAt: "2026-11-01T00:00:00Z", source: "archive-install", forgeId: 77, forgeSourceKey: "sp-mod", packageId: "src:sp-mod:77" };
fs.writeFileSync(
  metaFile(raiz, "registry"),
  JSON.stringify([
    { id: "ModA", displayName: "ModA", type: "server", ...entrada },
    { id: "ModA.dll", displayName: "ModA", type: "client", ...entrada }
  ])
);
// A sobra: a mesma pasta também na de desativados.
fs.mkdirSync(path.join(desativados, "ModA"));
fs.writeFileSync(path.join(desativados, "ModA", "package.json"), JSON.stringify({ name: "ModA", version: "0.9.0" }));

const servidores = () => scanMods(raiz, raiz).filter((m) => m.type === "server" && m.id === "ModA");

console.log("\nas duas cópias são reconhecidas");
check("duas linhas de servidor", servidores().map((m) => m.enabled).sort(), [false, true]);
check("as duas marcadas como duplicadas", servidores().map((m) => m.duplicateOnDisk), [true, true]);
check("a metade cliente não é duplicata", scanMods(raiz, raiz).find((m) => m.type === "client")?.duplicateOnDisk, undefined);

console.log("\nativar a cópia desativada não sobrescreve a ativa");
{
  const desativada = servidores().find((m) => !m.enabled)!;
  const r = toggleMod(raiz, raiz, desativada);
  check("recusa, com explicação", [r.success, /both the active and the disabled/.test(r.message)], [false, true]);
  check("a ativa continua com a versão dela", JSON.parse(fs.readFileSync(path.join(ativos, "ModA", "package.json"), "utf-8")).version, "1.0.0");
}

console.log("\nremover a cópia desativada remove SÓ ela");
{
  const desativada = servidores().find((m) => !m.enabled)!;
  const r = uninstallMod(raiz, raiz, desativada);
  check("removeu", r.success, true);
  check("a cópia desativada saiu", fs.existsSync(path.join(desativados, "ModA")), false);
  check("a cópia ativa continua (era o que se perdia)", fs.existsSync(path.join(ativos, "ModA")), true);
  check("a metade cliente do pacote continua", fs.existsSync(path.join(plugins, "ModA.dll")), true);
  check("o registro do mod continua (é da cópia que ficou)", JSON.parse(fs.readFileSync(metaFile(raiz, "registry"), "utf-8")).length, 2);
  check("agora é uma linha só, sem marca de duplicado", servidores().map((m) => [m.enabled, m.duplicateOnDisk]), [[true, undefined]]);
}

console.log("\nsem duplicata, remover continua levando o pacote inteiro");
{
  const ativa = servidores()[0];
  const r = uninstallMod(raiz, raiz, ativa);
  check("removeu as duas metades", [r.success, fs.existsSync(path.join(ativos, "ModA")), fs.existsSync(path.join(plugins, "ModA.dll"))], [true, false, false]);
}

console.log(`\n${ok} ok, ${fail} falhas\n`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
