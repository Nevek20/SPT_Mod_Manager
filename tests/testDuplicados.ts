/**
 * Duas pastas do mesmo mod na checagem de atualizações (relato do jsheppard):
 * "atualizar WTT Armory de 2.0.5 pra 3.0.0" com a 3.0.0 instalada. Havia uma
 * sobra da 2.0.5 em outra pasta; a consulta é por GUID e ficava valendo uma
 * versão com o nome da outra.
 */
import { checkForgeUpdates } from "../electron/modManager";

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
  "com.x.pacote": { id: 9, name: "Pacote", ultima: "1.1.0" }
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
      { name: "WTT-Armory", originalName: "WTT-Armory", version: "3.0.0", guid: "com.wtt.armory", type: "server" },
      { name: "WTTArmory-old", originalName: "WTTArmory-old", version: "2.0.5", guid: "com.wtt.armory", type: "server" },
      // Pacote de duas metades com o mesmo GUID: legítimo, não é duplicata.
      { name: "Pacote", originalName: "Pacote", version: "1.0.0", guid: "com.x.pacote", type: "server" },
      { name: "Pacote.dll", originalName: "Pacote", version: "1.0.0", guid: "com.x.pacote", type: "client" }
    ],
    "4.1.6"
  );

  console.log("\nduas pastas do mesmo mod");
  check("viram uma duplicata com as duas pastas e versões", r.duplicates, [
    { guid: "com.wtt.armory", mods: [{ name: "WTT-Armory", version: "3.0.0" }, { name: "WTTArmory-old", version: "2.0.5" }] }
  ]);
  check("o Armory NÃO aparece como atualização (a 3.0.0 já está instalada)", r.updates.map((u) => u.name).includes("WTT-Armory"), false);
  check("nem com o nome da sobra", r.updates.map((u) => u.name).includes("WTTArmory-old"), false);
  check("nenhuma versão do Armory foi mandada pra comparação", consultas.some((c) => c.startsWith("com.wtt.armory:")), false);

  console.log("\nmetade servidor + metade cliente do mesmo pacote");
  check("não é duplicata", (r.duplicates ?? []).some((d) => d.guid === "com.x.pacote"), false);
  check("e a atualização continua aparecendo", r.updates.map((u) => u.recommendedVersion), ["1.1.0"]);

  console.log(`\n${ok} ok, ${fail} falhas\n`);
  process.exit(fail ? 1 : 0);
})();
