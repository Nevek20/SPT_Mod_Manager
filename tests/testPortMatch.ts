/** Стем имени, Jaccard, Maintainer — подбор Порта; HTTP только через mock. */
import fs from "fs";
import os from "os";
import path from "path";
import {
  stemModName,
  stemTooShort,
  namesSimilar,
  maintainersOf,
  sharesMaintainer,
  pickPortCandidates,
  type PortHit
} from "../electron/modStem";
import { setHttpFetch } from "../electron/http";
import { suggestPortsForPending, writePending } from "../electron/transfer";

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

const FAMILY = [
  "cactuspies-transfer-loot-into-container-automatically",
  "transfer-loot-into-a-container-automatically",
  "cactuspies-transfer-loot-into-container-automatically-reupload",
  "cactuspies-transfer-loot-into-container-automatically-311-port",
  "cactuspies-transfer-loot-into-container-automatically-40x",
  "CactusPie's Transfer Loot Into Container Automatically"
];

console.log("стем семьи портов");
{
  const stems = FAMILY.map(stemModName);
  check("один стем", new Set(stems).size, 1);
  check("стем", stems[0], "transfer loot container automatically");
  check("не короткий", stemTooShort(stems[0]), false);
}

console.log("короткий стем");
{
  check("SAIN короткий", stemTooShort(stemModName("SAIN")), true);
  check("HUD короткий", stemTooShort(stemModName("HUD")), true);
}

console.log("схожесть Jaccard");
{
  for (let i = 0; i < FAMILY.length; i++) {
    for (let j = i + 1; j < FAMILY.length; j++) {
      check(`пара ${i}/${j}`, namesSimilar(FAMILY[i], FAMILY[j], FAMILY[j]), true);
    }
  }
  check("короткое слабое пересечение", namesSimilar("abcd efgh", "abcd ijkl"), false);
  check("чужой мод", namesSimilar(FAMILY[0], "SAIN - Solarint's AI Modifications"), false);
}

console.log("Maintainer");
{
  const original = maintainersOf({ owner: { id: 29315 }, additional_authors: [] });
  const port = maintainersOf({
    owner: { id: 15045 },
    additional_authors: [{ id: 5192 }, { id: 29315 }, { id: 34957 }]
  });
  const other = maintainersOf({ owner: { id: 1 }, additional_authors: [{ id: 2 }] });
  check("оригинал", original, [29315]);
  check("пересечение с портом", sharesMaintainer(original, port), true);
  check("чужой", sharesMaintainer(original, other), false);
}

console.log("отбор кандидатов");
{
  const hits: PortHit[] = [
    {
      id: 1166,
      name: "Transfer loot into a container automatically",
      slug: "transfer-loot-into-a-container-automatically",
      owner: { id: 29315, name: "CactusPie" },
      additional_authors: [],
      versions: [{ version: "1.0.0", link: "http://x", spt_version_constraint: "~3.11.0" }],
      updated_at: "2023-11-19T00:00:00.000Z"
    },
    {
      id: 2508,
      name: "CactusPie's Transfer Loot Into Container Automatically (4.0.x)",
      slug: "cactuspies-transfer-loot-into-container-automatically-40x",
      owner: { id: 15045, name: "diasiledu" },
      additional_authors: [{ id: 29315, name: "CactusPie" }],
      versions: [{ version: "1.2.0", link: "http://y", spt_version_constraint: "~4.0.0" }],
      updated_at: "2025-12-22T00:00:00.000Z"
    },
    {
      id: 9999,
      name: "Unrelated loot tool automatically",
      slug: "unrelated-loot-tool-automatically",
      owner: { id: 1, name: "other" },
      additional_authors: [],
      versions: [{ version: "1.0.0", link: "http://z", spt_version_constraint: "~4.0.0" }],
      updated_at: "2026-01-01T00:00:00.000Z"
    }
  ];
  const picked = pickPortCandidates({
    queryName: hits[0].name,
    querySlug: hits[0].slug,
    maintainers: [29315],
    currentId: 1166,
    sptVersion: "4.0.5",
    hits
  });
  check("только 4.0 порт", picked.map((p) => p.id), [2508]);
  check("лучший", picked[0]?.best, true);
}

console.log("ранг и версия без ссылки");
{
  const hits: PortHit[] = [
    {
      id: 10,
      name: "Transfer loot into a container automatically",
      slug: "transfer-loot-into-a-container-automatically",
      owner: { id: 29315, name: "CactusPie" },
      versions: [{ version: "1.0.0", link: "http://old", spt_version_constraint: "~4.0.0" }],
      updated_at: "2025-01-01T00:00:00.000Z"
    },
    {
      id: 11,
      name: "CactusPie's Transfer Loot Into Container Automatically (4.0.x)",
      slug: "cactuspies-transfer-loot-into-container-automatically-40x",
      owner: { id: 15045, name: "diasiledu" },
      additional_authors: [{ id: 29315 }],
      versions: [{ version: "1.2.0", link: "http://new", spt_version_constraint: "~4.0.0" }],
      updated_at: "2025-12-22T00:00:00.000Z"
    },
    {
      id: 12,
      name: "Transfer loot into a container automatically",
      slug: "transfer-loot-nolink",
      owner: { id: 29315, name: "CactusPie" },
      versions: [{ version: "9.0.0", spt_version_constraint: "~4.0.0" }],
      updated_at: "2026-06-01T00:00:00.000Z"
    }
  ];
  const picked = pickPortCandidates({
    queryName: hits[0].name,
    querySlug: hits[0].slug,
    maintainers: [29315],
    currentId: 1,
    sptVersion: "4.0.5",
    hits
  });
  check("без ссылки отброшен", picked.map((p) => p.id), [11, 10]);
  check("новее лучше", picked[0]?.id, 11);
  check("второй не лучший", picked[1]?.best, false);
}

function jsonRes(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function pastaMeta() {
  const raiz = path.join(os.tmpdir(), "spt-port-" + process.pid + "-" + Math.random().toString(16).slice(2));
  fs.rmSync(raiz, { recursive: true, force: true });
  fs.mkdirSync(raiz, { recursive: true });
  return raiz;
}

async function main() {
  const nodeFetch = globalThis.fetch.bind(globalThis);

  console.log("очередь без карточки");
  {
    const raiz = pastaMeta();
    const missing = await suggestPortsForPending(raiz, "default", "nope", "4.0.5");
    check("нет записи", { success: missing.success, reason: missing.reason }, { success: false, reason: "not-found" });
    writePending(raiz, "default", [{ key: "k", name: "SAIN", enabled: true, status: "waiting" }]);
    const need = await suggestPortsForPending(raiz, "default", "k", "4.0.5");
    check("нет страницы", { success: need.success, reason: need.reason }, { success: false, reason: "need-link" });
    fs.rmSync(raiz, { recursive: true, force: true });
  }

  console.log("короткий стем после карточки");
  {
    const raiz = pastaMeta();
    writePending(raiz, "default", [{ key: "k", name: "SAIN", forgeId: 7, enabled: true, status: "waiting" }]);
    setHttpFetch(async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/mod/7")) {
        return jsonRes(200, { data: { id: 7, name: "SAIN", slug: "sain", owner: { id: 1 }, additional_authors: [], versions: [] } });
      }
      return jsonRes(404, {});
    });
    const r = await suggestPortsForPending(raiz, "default", "k", "4.0.5");
    check("пустой стем", { success: r.success, reason: r.reason }, { success: false, reason: "empty-stem" });
    fs.rmSync(raiz, { recursive: true, force: true });
  }

  console.log("два filter[name] и guid после 404 id");
  {
    const raiz = pastaMeta();
    const title = "Transfer loot into a container automatically";
    const stem = stemModName(title);
    writePending(raiz, "default", [
      {
        key: "k",
        name: title,
        forgeName: title,
        forgeId: 1166,
        guid: "dead-guid",
        enabled: true,
        status: "waiting"
      }
    ]);
    const names: string[] = [];
    const card = {
      id: 1166,
      name: title,
      slug: "transfer-loot-into-a-container-automatically",
      owner: { id: 29315, name: "CactusPie" },
      additional_authors: [],
      versions: [{ version: "1.0.0", link: "http://x", spt_version_constraint: "~3.11.0" }]
    };
    const port = {
      id: 2508,
      name: "CactusPie's Transfer Loot Into Container Automatically (4.0.x)",
      slug: "cactuspies-transfer-loot-into-container-automatically-40x",
      owner: { id: 15045, name: "diasiledu" },
      additional_authors: [{ id: 29315, name: "CactusPie" }],
      versions: [{ version: "1.2.0", link: "http://y", spt_version_constraint: "~4.0.0" }],
      updated_at: "2025-12-22T00:00:00.000Z"
    };
    setHttpFetch(async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/mod/1166")) return jsonRes(404, {});
      if (u.searchParams.get("filter[guid]") === "dead-guid") return jsonRes(200, { data: [card] });
      const q = u.searchParams.get("filter[name]");
      if (q) {
        names.push(q);
        return jsonRes(200, { data: [card, port] });
      }
      return jsonRes(404, {});
    });
    const r = await suggestPortsForPending(raiz, "default", "k", "4.0.5");
    check("успех через guid", r.success, true);
    check("кандидат 2508", r.candidates.map((c) => c.id), [2508]);
    check("два запроса имени", [...new Set(names)].sort(), [stem, title].sort());
    fs.rmSync(raiz, { recursive: true, force: true });
  }

  setHttpFetch(nodeFetch);
  console.log(`\n${ok} ok, ${fail} fail`);
  if (fail) process.exit(1);
}

void main();
