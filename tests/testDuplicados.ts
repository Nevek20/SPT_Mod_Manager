/**
 * Duas pastas do mesmo mod na checagem de atualizações (relato do jsheppard):
 * "atualizar WTT Armory de 2.0.5 pra 3.0.0" com a 3.0.0 instalada. Havia uma
 * sobra da 2.0.5 em outra pasta; a consulta é por GUID e ficava valendo uma
 * versão com o nome da outra.
 *
 * E o contrário: partes de um mod só (a biblioteca solta do UI Fixes, um segundo
 * plugin) não são cópia. Mandar remover uma delas quebraria o mod.
 */
import fs from "fs";
import os from "os";
import path from "path";
import AdmZip from "adm-zip";
import { checkInstallation } from "../electron/health";
import { checkForgeUpdates, installModFromArchive } from "../electron/modManager";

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

const CATALOGO: Record<string, { id: number; name: string; ultima: string }> = {
  "com.wtt.armory": { id: 2246, name: "WTT- Armory", ultima: "3.0.0" },
  "com.x.pacote": { id: 9, name: "Pacote", ultima: "1.1.0" },
  "com.tyfon.uifixes": { id: 1342, name: "UI Fixes", ultima: "6.0.6" },
  "com.x.duplo": { id: 456, name: "Duplo", ultima: "3.4.0" },
  "com.x.legado": { id: 77, name: "Legado", ultima: "2.0.0" }
};
const consultas: string[] = [];

(globalThis as { fetch: unknown }).fetch = async (entrada: unknown) => {
  const u = new URL(String(entrada));
  let corpo: unknown;
  if (u.pathname.endsWith("/mods/updates")) {
    const mods = (u.searchParams.get("mods") ?? "").split(",").filter(Boolean);
    consultas.push(...mods);
    const updates = [];
    for (const par of mods) {
      const corte = par.lastIndexOf(":");
      const guid = par.slice(0, corte);
      const versao = par.slice(corte + 1);
      const m = CATALOGO[guid];
      if (m && versao !== m.ultima) {
        updates.push({
          current_version: { mod_id: m.id, guid, name: m.name, version: versao },
          recommended_version: { version: m.ultima, link: `https://fonte/${m.id}/${m.ultima}` },
          update_reason: "newer_version_available"
        });
      }
    }
    corpo = { success: true, data: { spt_version: "4.1.6", updates, blocked_updates: [], up_to_date: [], incompatible_with_spt: [] } };
  } else {
    const guids = (u.searchParams.get("filter[guid]") ?? "").split(",").filter(Boolean);
    corpo = {
      success: true,
      data: guids
        .filter((g) => CATALOGO[g])
        .map((g) => ({ id: CATALOGO[g].id, guid: g, name: CATALOGO[g].name, versions: [{ version: CATALOGO[g].ultima, link: "x" }] }))
    };
  }
  return new Response(JSON.stringify(corpo), { status: 200, headers: { "content-type": "application/json" } });
};

(async () => {
  const r = await checkForgeUpdates(
    [
      { name: "WTT-Armory", originalName: "WTT-Armory", version: "3.0.0", guid: "com.wtt.armory", dllGuid: "com.wtt.armory", type: "server" },
      { name: "WTTArmory-old", originalName: "WTTArmory-old", version: "2.0.5", guid: "com.wtt.armory", dllGuid: "com.WTT.Armory", type: "server" },
      // Pacote de duas metades com o mesmo GUID: legítimo, não é duplicata.
      { name: "Pacote", originalName: "Pacote", version: "1.0.0", guid: "com.x.pacote", dllGuid: "com.x.pacote", type: "server" },
      { name: "Pacote.Client", originalName: "Pacote.Client", version: "1.0.0", guid: "com.x.pacote", dllGuid: "com.x.pacote", type: "client" },
      // UI Fixes instalado pelo app: o registro dá o mesmo GUID aos três, mas o
      // plugin declara outro e a biblioteca não declara nenhum.
      { name: "Tyfon.UIFixes.Net", originalName: "Tyfon.UIFixes.Net", version: "6.0.5", guid: "com.tyfon.uifixes", type: "client" },
      { name: "Tyfon.UIFixes", originalName: "Tyfon.UIFixes", version: "6.0.5", guid: "com.tyfon.uifixes", dllGuid: "Tyfon.UIFixes", type: "client" },
      { name: "Tyfon.UIFixes.Server", originalName: "Tyfon.UIFixes.Server", version: "6.0.5", guid: "com.tyfon.uifixes", dllGuid: "com.tyfon.uifixes", type: "server" },
      // Dois plugins e uma biblioteca na mesma página: o que tem o GUID dela responde por todos.
      { name: "Duplo.Extra", originalName: "Duplo.Extra", version: "1.0.0", guid: "com.x.duplo", dllGuid: "com.x.duplo.extra", type: "client" },
      { name: "Duplo", originalName: "Duplo", version: "3.4.0", guid: "com.x.duplo", dllGuid: "com.x.duplo", type: "client" },
      { name: "Duplo.Net", originalName: "Duplo.Net", version: "2.0.0", guid: "com.x.duplo", type: "client" },
      // SPT 3: mod de servidor com package.json não tem GUID, e pode ser cópia.
      { name: "legado-1.0.0", originalName: "legado-1.0.0", version: "1.0.0", guid: "com.x.legado", type: "server" },
      { name: "legado-2.0.0", originalName: "legado-2.0.0", version: "2.0.0", guid: "com.x.legado", type: "server" }
    ],
    "4.1.6"
  );

  console.log("\nduas pastas do mesmo mod");
  check("viram uma duplicata com as duas pastas e versões", r.duplicates, [
    { guid: "com.wtt.armory", mods: [{ name: "WTT-Armory", version: "3.0.0" }, { name: "WTTArmory-old", version: "2.0.5" }] },
    { guid: "com.x.legado", mods: [{ name: "legado-1.0.0", version: "1.0.0" }, { name: "legado-2.0.0", version: "2.0.0" }] }
  ]);
  check("o Armory NÃO aparece como atualização (a 3.0.0 já está instalada)", r.updates.map((u) => u.name).includes("WTT-Armory"), false);
  check("nem com o nome da sobra", r.updates.map((u) => u.name).includes("WTTArmory-old"), false);
  check("nenhuma versão do Armory foi mandada pra comparação", consultas.some((c) => c.startsWith("com.wtt.armory:")), false);

  console.log("\nmetade servidor + metade cliente do mesmo pacote");
  check("não é duplicata", (r.duplicates ?? []).some((d) => d.guid === "com.x.pacote"), false);
  check("e a atualização continua aparecendo", r.updates.filter((u) => u.guid === "com.x.pacote").map((u) => u.recommendedVersion), ["1.1.0"]);

  console.log("\npartes de um mod só");
  check("biblioteca solta e segundo plugin não são cópia", (r.duplicates ?? []).some((d) => /uifixes|duplo/.test(d.guid)), false);
  check("o UI Fixes continua recebendo atualização, uma vez só", r.updates.filter((u) => u.guid === "com.tyfon.uifixes").map((u) => u.recommendedVersion), ["6.0.6"]);
  check("a biblioteca não aparece em lista nenhuma", JSON.stringify(r).includes("UIFixes.Net"), false);
  check("a versão das outras partes não vira atualização falsa", [consultas.filter((c) => c.startsWith("com.x.duplo:")), r.updates.some((u) => u.guid === "com.x.duplo")], [["com.x.duplo:3.4.0"], false]);

  const sozinha = await checkForgeUpdates([{ name: "Tyfon.UIFixes.Net", originalName: "Tyfon.UIFixes.Net", version: "6.0.5", guid: "com.tyfon.uifixes", type: "client" }], "4.1.6");
  check("sem o mod do lado, a biblioteca responde por ele", sozinha.updates.map((u) => `${u.name} ${u.recommendedVersion}`), ["Tyfon.UIFixes.Net 6.0.6"]);

  console.log("\nchecagem da instalação");
  {
    // Mesmo formato do UI Fixes: plugin e biblioteca soltos em plugins, instalados
    // pelo app, que grava o GUID da página nos dois. Aqui ele é o do próprio plugin,
    // o caso mais comum.
    const jogo = fs.mkdtempSync(path.join(os.tmpdir(), "copias-"));
    const plugins = path.join(jogo, "BepInEx", "plugins");
    fs.mkdirSync(path.join(jogo, "user", "mods"), { recursive: true });
    const fixture = (nome: string) => fs.readFileSync(path.join(__dirname, "fixtures", `${nome}.dll`));
    const zip = new AdmZip();
    zip.addFile("BepInEx/plugins/Mod.dll", fixture("Client41"));
    zip.addFile("BepInEx/plugins/Mod.Net.dll", fixture("Biblioteca"));
    const arq = path.join(jogo, "mod.zip");
    zip.writeZip(arq);
    const inst = await installModFromArchive(jogo, jogo, arq, undefined, { id: 1, guid: "com.teste.quarentaeum", version: "1.0.0" });
    const copias = () => checkInstallation(jogo, jogo).filter((p) => p.kind === "duplicate-guid").map((p) => [p.params.guid, [...p.paths].sort()]);
    check("plugin + biblioteca do mesmo pacote: nada a apontar", [inst.success, copias()], [true, []]);
    fs.mkdirSync(path.join(plugins, "Mod-velho"));
    fs.writeFileSync(path.join(plugins, "Mod-velho", "Mod.dll"), fixture("Client41"));
    check("uma cópia de verdade do plugin continua sendo apontada", copias(), [["com.teste.quarentaeum", ["BepInEx/plugins/Mod-velho", "BepInEx/plugins/Mod.dll"]]]);
    fs.rmSync(jogo, { recursive: true, force: true });
  }

  console.log(`\n${ok} ok, ${fail} falhas\n`);
  process.exit(fail ? 1 : 0);
})();
