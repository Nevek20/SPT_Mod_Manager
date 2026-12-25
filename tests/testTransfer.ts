/** Перенос списка модов между установками SPT (electron/transfer.ts). */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createProfile, switchProfile } from "../electron/profiles";
import { mesmoMajorMinor } from "../electron/semver";
import {
  applyKeybinds,
  copyConfigs,
  copyPackages,
  copySavesFrom,
  deletePendingForProfile,
  identidadePacote,
  listFromSource,
  listPending,
  mergeControlIni,
  mergePendingItems,
  previewSameFolder,
  copyUserTree,
  findControlIni,
  recheckPending,
  writePending,
  type CatalogHit,
  type PendingItem,
  type TransferItem
} from "../electron/transfer";
import { startTransfer, previewTransfer } from "../electron/transfer";
import { faixaMesmoMinor } from "../electron/semver";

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

function pastaSpt(nome: string) {
  const raiz = path.join(os.tmpdir(), nome);
  fs.rmSync(raiz, { recursive: true, force: true });
  fs.mkdirSync(path.join(raiz, "BepInEx", "plugins"), { recursive: true });
  fs.mkdirSync(path.join(raiz, "user", "mods"), { recursive: true });
  fs.writeFileSync(path.join(raiz, "SPT.Server.exe"), "");
  fs.writeFileSync(path.join(raiz, "EscapeFromTarkov.exe"), "");
  return raiz;
}

function servidor(raiz: string, nome: string) {
  fs.mkdirSync(path.join(raiz, "user", "mods", nome), { recursive: true });
  fs.writeFileSync(path.join(raiz, "user", "mods", nome, "package.json"), JSON.stringify({ name: nome, version: "1.0.0", author: "x" }));
}

async function main() {
console.log("\nmesmo major.minor");
check("3.11.4 и 3.11.5", mesmoMajorMinor("3.11.4", "3.11.5"), true);
check("3.11 и 4.0", mesmoMajorMinor("3.11.4", "4.0.0"), false);
check("пустая", mesmoMajorMinor(undefined, "4.0.0"), false);

console.log("\nснимок активного профиля, не всего диска");
{
  const src = pastaSpt("spt-tr-src-" + process.pid);
  servidor(src, "SAIN");
  servidor(src, "Realism");
  servidor(src, "Weather");
  const fika = createProfile(src, src, "Fika");
  check("создали Fika", fika.success, true);
  // На диске 3 мода; активный Fika — копия состояния (все трое).
  // Переключаемся на Default: Fika в файле остаётся с тремя. Добавляем мод только на диск
  // после ухода с Fika — в активном Default он будет, если нет файла... Default фотографируется при switch.
  check("на Fika в списке 3", listFromSource(src, src).map((m) => m.name).sort(), ["Realism", "SAIN", "Weather"]);
  switchProfile(src, src, "default");
  servidor(src, "OnlyDefault");
  // Активный Default после switch сфотографирован БЕЗ OnlyDefault. stored Default — 3 мода.
  // OnlyDefault на диске, но не в сохранённом активном профиле.
  const lista = listFromSource(src, src);
  check("активный Default без папки, которой не было в снимке", lista.some((m) => m.name === "OnlyDefault"), false);
  fs.rmSync(src, { recursive: true, force: true });
}

console.log("\nнет profiles.json — диск как Default");
{
  const src = pastaSpt("spt-tr-nofile-" + process.pid);
  servidor(src, "SAIN");
  check(
    "члены с диска",
    listFromSource(src, src).map((m) => m.name),
    ["SAIN"]
  );
  check("снимок не пишет profiles.json", fs.existsSync(path.join(src, "user", "spt-mod-manager", "profiles.json")), false);
  fs.rmSync(src, { recursive: true, force: true });
}

console.log("\nчлен профиля без папки всё равно в списке");
{
  const src = pastaSpt("spt-tr-missing-" + process.pid);
  servidor(src, "SAIN");
  createProfile(src, src, "Solo");
  fs.rmSync(path.join(src, "user", "mods", "SAIN"), { recursive: true, force: true });
  const lista = listFromSource(src, src);
  check("SAIN без папки", lista.some((m) => m.name === "SAIN"), true);
  fs.rmSync(src, { recursive: true, force: true });
}

console.log("\nта же папка");
{
  const a = pastaSpt("spt-tr-same-" + process.pid);
  check("отказ", previewSameFolder(a, a), true);
  check("разные", previewSameFolder(a, a + "-other"), false);
  fs.rmSync(a, { recursive: true, force: true });
}

console.log("\nmerge очереди: первая запись побеждает");
{
  const a: PendingItem = {
    key: "com.sain",
    name: "SAIN",
    enabled: true,
    status: "waiting",
    sourceSptVersion: "3.11.4"
  };
  const b: PendingItem = {
    key: "com.sain",
    name: "SAIN renamed",
    enabled: false,
    status: "waiting",
    sourceSptVersion: "3.11.5"
  };
  const merged = mergePendingItems([a], [b]);
  check("не перезаписали enabled", merged[0].enabled, true);
  check("имя старое", merged[0].name, "SAIN");
  check("новый ключ добавили", mergePendingItems([a], [{ ...b, key: "com.other", name: "Other" }]).length, 2);
}

console.log("\nочередь ключуется id профиля");
{
  const tgt = pastaSpt("spt-tr-pend-" + process.pid);
  const item: PendingItem = {
    key: "com.sain",
    name: "SAIN",
    enabled: true,
    status: "waiting",
    sourceSptVersion: "3.11"
  };
  writePending(tgt, "p-solo", [item]);
  writePending(tgt, "p-fika", [{ ...item, key: "com.weather", name: "Weather" }]);
  check("solo видит SAIN", listPending(tgt, "p-solo").map((p) => p.name), ["SAIN"]);
  check("fika видит Weather", listPending(tgt, "p-fika").map((p) => p.name), ["Weather"]);
  deletePendingForProfile(tgt, "p-solo");
  check("после удаления профиля очередь пуста", listPending(tgt, "p-solo").length, 0);
  check("чужой профиль цел", listPending(tgt, "p-fika").length, 1);
  fs.rmSync(tgt, { recursive: true, force: true });
}

console.log("\nкопия пакетов: тот же minor копирует, конфликт имени — пропуск");
{
  const src = pastaSpt("spt-tr-copy-src-" + process.pid);
  const dst = pastaSpt("spt-tr-copy-dst-" + process.pid);
  servidor(src, "SAIN");
  servidor(dst, "SAIN");
  servidor(src, "Realism");
  const items: TransferItem[] = [
    { key: "SAIN", name: "SAIN", type: "server", enabled: true, id: "SAIN" },
    { key: "Realism", name: "Realism", type: "server", enabled: true, id: "Realism" }
  ];
  const r = copyPackages(src, src, dst, dst, items);
  check("конфликт SAIN", r.skippedClash.includes("SAIN"), true);
  check("скопировали Realism", fs.existsSync(path.join(dst, "user", "mods", "Realism")), true);
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dst, { recursive: true, force: true });
}

console.log("\npreview: разный minor не копирует пакеты, каталог решает waiting/found");
{
  const src = pastaSpt("spt-tr-prev-src-" + process.pid);
  const dst = pastaSpt("spt-tr-prev-dst-" + process.pid);
  servidor(src, "SAIN");
  servidor(src, "Ghost");
  const lookup = async (items: TransferItem[]): Promise<Map<string, CatalogHit>> => {
    const m = new Map<string, CatalogHit>();
    for (const it of items) {
      if (it.name === "SAIN")
        m.set(it.key, { kind: "install", downloadLink: "https://example.test/sain.zip", version: "2.0.0", forgeName: "SAIN" });
      else m.set(it.key, { kind: "waiting" });
    }
    return m;
  };
  const prev = await previewTransfer(src, dst, "3.11.4", "4.0.0", lookup);
  check("не копируем пакеты", prev.copyPackages, false);
  check("SAIN в установку", prev.rows.find((r) => r.name === "SAIN")?.action, "install");
  check("Ghost ждёт", prev.rows.find((r) => r.name === "Ghost")?.action, "waiting");
  const started = await startTransfer(src, dst, "3.11.4", "4.0.0", "default", lookup);
  check("в очереди только waiting", started.pending.map((p) => p.name), ["Ghost"]);
  check("на цели нет файлов SAIN", fs.existsSync(path.join(dst, "user", "mods", "SAIN")), false);
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dst, { recursive: true, force: true });
}

console.log("\nmerge Control.ini по keyName");
{
  const src = JSON.stringify([
    { keyName: "Sprint", variants: [{ keyCode: ["LeftShift"] }], pressType: "Continuous" },
    { keyName: "Jump", variants: [{ keyCode: ["Space"] }], pressType: "Press" },
    { keyName: "OldAction", variants: [{ keyCode: ["X"] }], pressType: "Press" }
  ]);
  const tgt = JSON.stringify([
    { keyName: "Sprint", variants: [{ keyCode: ["W"] }], pressType: "Toggle" },
    { keyName: "Jump", variants: [{ keyCode: ["Space"] }], pressType: "Press" },
    { keyName: "NewAction", variants: [{ keyCode: ["N"] }], pressType: "Press" }
  ]);
  const r = mergeControlIni(src, tgt);
  check("перенесли 2", r.transferred, 2);
  check("нет на цели", r.missing, ["OldAction"]);
  const parsed = JSON.parse(r.merged) as { keyName: string; pressType: string }[];
  check("Sprint с источника", parsed.find((x) => x.keyName === "Sprint")?.pressType, "Continuous");
  check("NewAction не тронут", parsed.find((x) => x.keyName === "NewAction")?.pressType, "Press");
}

console.log("\nнет Control.ini на цели");
{
  const src = pastaSpt("spt-tr-kb-src-" + process.pid);
  const dst = pastaSpt("spt-tr-kb-dst-" + process.pid);
  check("на цели нет файла", findControlIni(dst), null);
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dst, { recursive: true, force: true });
}

console.log("\nкопия user без mods/profiles/meta");
{
  const src = pastaSpt("spt-tr-cfg-src-" + process.pid);
  const dst = pastaSpt("spt-tr-cfg-dst-" + process.pid);
  fs.mkdirSync(path.join(src, "user", "sptsettings"), { recursive: true });
  fs.writeFileSync(path.join(src, "user", "sptsettings", "Control.ini"), "[]");
  fs.mkdirSync(path.join(src, "user", "profiles"), { recursive: true });
  fs.writeFileSync(path.join(src, "user", "profiles", "pmc.json"), "{}");
  fs.mkdirSync(path.join(src, "user", "spt-mod-manager"), { recursive: true });
  fs.writeFileSync(path.join(src, "user", "spt-mod-manager", "registry.json"), "[]");
  servidor(src, "SAIN");
  copyUserTree(src, dst, { skip: new Set(["mods", "mods.disabled", "profiles", "spt-mod-manager"]) });
  check("Control.ini скопирован", fs.existsSync(path.join(dst, "user", "sptsettings", "Control.ini")), true);
  check("сейв не копировали", fs.existsSync(path.join(dst, "user", "profiles", "pmc.json")), false);
  check("мод не копировали", fs.existsSync(path.join(dst, "user", "mods", "SAIN")), false);
  check("meta не копировали", fs.existsSync(path.join(dst, "user", "spt-mod-manager", "registry.json")), false);
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dst, { recursive: true, force: true });
}

console.log("\nидентичность пакета");
check("guid главный", identidadePacote({ name: "SAIN", guid: "com.sain" }), "com.sain");
check("forgeId со источником", identidadePacote({ name: "SAIN", forgeId: 9, forgeSourceKey: "sp-mod" }), "sp-mod:9");
check("faixa той же линейки", faixaMesmoMinor("3.11.4"), "~3.11.0");

console.log("\nвыключенный член профиля остаётся выключенным");
{
  const src = pastaSpt("spt-tr-off-" + process.pid);
  servidor(src, "SAIN");
  servidor(src, "Realism");
  fs.mkdirSync(path.join(src, "user", "mods.disabled"), { recursive: true });
  fs.renameSync(path.join(src, "user", "mods", "SAIN"), path.join(src, "user", "mods.disabled", "SAIN"));
  createProfile(src, src, "Solo");
  const lista = listFromSource(src, src);
  check("SAIN выключен", lista.find((m) => m.name === "SAIN")?.enabled, false);
  check("Realism включён", lista.find((m) => m.name === "Realism")?.enabled, true);
  fs.rmSync(src, { recursive: true, force: true });
}

console.log("\npreviewTransfer: та же папка — отказ");
{
  const a = pastaSpt("spt-tr-prev-same-" + process.pid);
  const prev = await previewTransfer(a, a, "3.11.4", "3.11.5");
  check("success false", prev.success, false);
  fs.rmSync(a, { recursive: true, force: true });
}

console.log("\nтот же minor: копирует пакет, конфликт имени в превью already, без файлов — каталог");
{
  const src = pastaSpt("spt-tr-same-src-" + process.pid);
  const dst = pastaSpt("spt-tr-same-dst-" + process.pid);
  servidor(src, "SAIN");
  servidor(src, "Realism");
  servidor(src, "Ghost");
  servidor(dst, "SAIN");
  createProfile(src, src, "Solo");
  fs.rmSync(path.join(src, "user", "mods", "Ghost"), { recursive: true, force: true });
  const lookup = async (items: TransferItem[]): Promise<Map<string, CatalogHit>> => {
    const m = new Map<string, CatalogHit>();
    for (const it of items) m.set(it.key, { kind: "waiting" });
    return m;
  };
  const prev = await previewTransfer(src, dst, "3.11.4", "3.11.5", lookup);
  check("копируем пакеты", prev.copyPackages, true);
  check("SAIN уже есть", prev.rows.find((r) => r.name === "SAIN")?.action, "already");
  check("Realism копируем", prev.rows.find((r) => r.name === "Realism")?.action, "copy");
  check("Ghost без папки ждёт", prev.rows.find((r) => r.name === "Ghost")?.action, "waiting");
  const started = await startTransfer(src, dst, "3.11.4", "3.11.5", "default", lookup);
  check("Realism на цели", fs.existsSync(path.join(dst, "user", "mods", "Realism")), true);
  check("Ghost не скопировали", fs.existsSync(path.join(dst, "user", "mods", "Ghost")), false);
  check("в ожидании Ghost", started.pending.map((p) => p.name), ["Ghost"]);
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dst, { recursive: true, force: true });
}

console.log("\nповторный перенос не перезаписывает очередь");
{
  const src = pastaSpt("spt-tr-merge-src-" + process.pid);
  const dst = pastaSpt("spt-tr-merge-dst-" + process.pid);
  servidor(src, "Ghost");
  fs.mkdirSync(path.join(src, "user", "mods.disabled"), { recursive: true });
  fs.renameSync(path.join(src, "user", "mods", "Ghost"), path.join(src, "user", "mods.disabled", "Ghost"));
  writePending(dst, "default", [{ key: "Ghost", name: "Ghost", enabled: true, status: "waiting", sourceSptVersion: "3.11.4" }]);
  const lookup = async (items: TransferItem[]): Promise<Map<string, CatalogHit>> => {
    const m = new Map<string, CatalogHit>();
    for (const it of items) m.set(it.key, { kind: "waiting" });
    return m;
  };
  await startTransfer(src, dst, "3.11.4", "4.0.0", "default", lookup);
  check("enabled старый", listPending(dst, "default").find((p) => p.key === "Ghost")?.enabled, true);
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dst, { recursive: true, force: true });
}

console.log("\nrecheck одной записи не затирает остальные");
{
  const tgt = pastaSpt("spt-tr-recheck-" + process.pid);
  writePending(tgt, "default", [
    { key: "com.sain", name: "SAIN", enabled: true, status: "waiting" },
    { key: "com.ghost", name: "Ghost", enabled: true, status: "waiting" }
  ]);
  const lookup = async (items: TransferItem[]): Promise<Map<string, CatalogHit>> => {
    const m = new Map<string, CatalogHit>();
    for (const it of items) {
      m.set(it.key, it.name === "SAIN" ? { kind: "install", downloadLink: "https://example.test/sain.zip", version: "1.0.0" } : { kind: "waiting" });
    }
    return m;
  };
  const r = await recheckPending(tgt, "4.0.0", "default", listPending(tgt, "default").filter((p) => p.key === "com.sain"), lookup);
  check("SAIN в установку", r.toInstall.map((x) => x.name), ["SAIN"]);
  check("Ghost на месте", listPending(tgt, "default").some((p) => p.key === "com.ghost"), true);
  fs.rmSync(tgt, { recursive: true, force: true });
}

console.log("\nмод уже на цели при recheck снимается с очереди");
{
  const tgt = pastaSpt("spt-tr-already-" + process.pid);
  servidor(tgt, "SAIN");
  writePending(tgt, "default", [{ key: "SAIN", name: "SAIN", enabled: true, status: "waiting" }]);
  const lookup = async (): Promise<Map<string, CatalogHit>> => new Map();
  await recheckPending(tgt, "4.0.0", "default", listPending(tgt, "default"), lookup);
  check("очередь пуста", listPending(tgt, "default").length, 0);
  fs.rmSync(tgt, { recursive: true, force: true });
}

console.log("\ncopy configs / saves: тот же minor копирует, другой — отказ");
{
  const src = pastaSpt("spt-tr-cfg2-src-" + process.pid);
  const dst = pastaSpt("spt-tr-cfg2-dst-" + process.pid);
  fs.mkdirSync(path.join(src, "BepInEx", "config"), { recursive: true });
  fs.writeFileSync(path.join(src, "BepInEx", "config", "mod.cfg"), "x=1");
  fs.mkdirSync(path.join(src, "user", "sptsettings"), { recursive: true });
  fs.writeFileSync(path.join(src, "user", "sptsettings", "Control.ini"), "[]");
  fs.mkdirSync(path.join(src, "user", "profiles"), { recursive: true });
  fs.writeFileSync(path.join(src, "user", "profiles", "pmc.json"), "{}");
  servidor(src, "SAIN");
  const bad = copyConfigs(src, dst, "3.11.4", "4.0.0");
  check("configs другой minor", bad.success, false);
  check("cfg не скопирован", fs.existsSync(path.join(dst, "BepInEx", "config", "mod.cfg")), false);
  const okCfg = copyConfigs(src, dst, "3.11.4", "3.11.5");
  check("configs тот же minor", okCfg.success, true);
  check("cfg на цели", fs.existsSync(path.join(dst, "BepInEx", "config", "mod.cfg")), true);
  check("мод не уехал с конфигами", fs.existsSync(path.join(dst, "user", "mods", "SAIN")), false);
  const badSave = copySavesFrom(src, dst, "3.11.4", "4.0.0");
  check("saves другой minor", badSave.success, false);
  check("сейв не скопирован", fs.existsSync(path.join(dst, "user", "profiles", "pmc.json")), false);
  const okSave = copySavesFrom(src, dst, "3.11.4", "3.11.5");
  check("saves тот же minor", okSave.success, true);
  check("сейв на цели", fs.existsSync(path.join(dst, "user", "profiles", "pmc.json")), true);
  const same = copyConfigs(src, src, "3.11.4", "3.11.4");
  check("configs та же папка", same.success, false);
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dst, { recursive: true, force: true });
}

console.log("\napplyKeybinds: нет файла на цели; merge пишет");
{
  const src = pastaSpt("spt-tr-kb2-src-" + process.pid);
  const dst = pastaSpt("spt-tr-kb2-dst-" + process.pid);
  fs.mkdirSync(path.join(src, "user", "sptsettings"), { recursive: true });
  fs.writeFileSync(
    path.join(src, "user", "sptsettings", "Control.ini"),
    JSON.stringify([{ keyName: "Sprint", variants: [{ keyCode: ["LeftShift"] }], pressType: "Continuous" }])
  );
  const noTgt = applyKeybinds(src, dst);
  check("отказ без цели", noTgt.success, false);
  fs.mkdirSync(path.join(dst, "user", "sptsettings"), { recursive: true });
  fs.writeFileSync(
    path.join(dst, "user", "sptsettings", "Control.ini"),
    JSON.stringify([
      { keyName: "Sprint", variants: [{ keyCode: ["W"] }], pressType: "Toggle" },
      { keyName: "Jump", variants: [{ keyCode: ["Space"] }], pressType: "Press" }
    ])
  );
  const r = applyKeybinds(src, dst);
  check("перенесли Sprint", r.success, true);
  check("transferred 1", r.transferred, 1);
  const parsed = JSON.parse(fs.readFileSync(path.join(dst, "user", "sptsettings", "Control.ini"), "utf-8")) as { keyName: string; pressType: string }[];
  check("Sprint с источника на диске", parsed.find((x) => x.keyName === "Sprint")?.pressType, "Continuous");
  check("Jump цел", parsed.find((x) => x.keyName === "Jump")?.pressType, "Press");
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dst, { recursive: true, force: true });
}

console.log("\nатомарная запись очереди");
{
  const tgt = pastaSpt("spt-tr-atom-" + process.pid);
  writePending(tgt, "default", [{ key: "com.sain", name: "SAIN", enabled: true, status: "waiting" }]);
  const meta = path.join(tgt, "user", "spt-mod-manager");
  const json = JSON.parse(fs.readFileSync(path.join(meta, "pending-transfer.json"), "utf-8"));
  check("файл читается", Array.isArray(json.profiles.default), true);
  check("нет tmp", fs.readdirSync(meta).filter((n: string) => n.endsWith(".tmp")).length, 0);
  fs.rmSync(tgt, { recursive: true, force: true });
}

console.log(`\n${ok} ok, ${fail} fail`);
if (fail) process.exit(1);
}

void main();
