// Addons: instalar dentro da pasta do pai sem mexer no registro, guardar o que
// foi sobrescrito, remover devolvendo o pai como estava, e escolher a versão
// do addon pela versão instalada do pai.
import fs from "fs";
import os from "os";
import path from "path";
import AdmZip from "adm-zip";
import { installAddonFromArchive, uninstallAddon, listInstalledAddons, normalizarRel } from "../electron/addons";
import { escolherVersaoAddon, anotarVersoesAddon, type CatalogAddon } from "../electron/modManager";

let falhas = 0;
function check(cond: boolean, msg: string) {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${msg}`);
  if (!cond) falhas++;
}

function zip(arquivo: string, conteudo: Record<string, string>) {
  const z = new AdmZip();
  for (const [rel, texto] of Object.entries(conteudo)) z.addFile(rel, Buffer.from(texto));
  z.writeZip(arquivo);
}

const ler = (f: string) => fs.readFileSync(f, "utf-8");

(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "addons-"));
  const raiz = path.join(base, "SPT");
  const pai = path.join(raiz, "BepInEx", "plugins", "mpstark-dynamicmaps");
  fs.mkdirSync(path.join(pai, "Configs"), { recursive: true });
  fs.writeFileSync(path.join(pai, "DynamicMaps.dll"), "dll");
  fs.writeFileSync(path.join(pai, "Configs", "Customs.jsonc"), "ORIGINAL");
  const servidorPai = path.join(raiz, "user", "mods.disabled", "Satellite");
  fs.mkdirSync(servidorPai, { recursive: true });
  fs.writeFileSync(path.join(servidorPai, "Satellite.dll"), "dll");
  fs.mkdirSync(path.join(raiz, "user", "mods"), { recursive: true });

  // --- addon de client, com caixa trocada e um arquivo que sobrescreve o pai ---
  const a1 = path.join(base, "darkmode.zip");
  zip(a1, {
    "Bepinex/Plugins/mpstark-dynamicmaps/Addons/Dark/Customs_Dark.jsonc": "DARK",
    "Bepinex/Plugins/mpstark-dynamicmaps/Configs/Customs.jsonc": "ADDON"
  });
  let r = await installAddonFromArchive(raiz, raiz, a1, { addonId: 246, name: "DarkMode", version: "1.0.0", modId: 1431 });
  check(r.success, `instala addon de client (${r.message})`);
  check(fs.existsSync(path.join(pai, "Addons", "Dark", "Customs_Dark.jsonc")), "arquivo novo cai dentro da pasta do pai, caixa normalizada");
  // Pelos nomes listados: no Windows, "Bepinex" e "BepInEx" são a mesma pasta pro existsSync.
  check(fs.readdirSync(raiz).filter((n) => n.toLowerCase() === "bepinex").join() === "BepInEx", "não cria uma segunda pasta Bepinex");
  check(ler(path.join(pai, "Configs", "Customs.jsonc")) === "ADDON", "sobrescreve o arquivo do pai");
  const lista = listInstalledAddons(raiz);
  check(lista.length === 1 && lista[0].files.length === 2 && lista[0].modId === 1431, "registrado com os 2 arquivos e o id do pai");
  check(fs.readdirSync(raiz).every((n) => !n.startsWith(".tmp-")), "não deixa pasta temporária");

  // --- reinstalar (nova versão) mantém o backup do ORIGINAL ---
  r = await installAddonFromArchive(raiz, raiz, a1, { addonId: 246, name: "DarkMode", version: "1.0.1", modId: 1431 });
  check(r.success && listInstalledAddons(raiz)[0].version === "1.0.1", "atualizar o addon troca a versão registrada");

  r = uninstallAddon(raiz, raiz, 246);
  check(r.success, "remove o addon");
  check(ler(path.join(pai, "Configs", "Customs.jsonc")) === "ORIGINAL", "devolve o arquivo original do pai (mesmo após reinstalar)");
  check(!fs.existsSync(path.join(pai, "Addons")), "pastas que ficaram vazias saem");
  check(fs.existsSync(path.join(pai, "DynamicMaps.dll")), "o pai continua inteiro");
  check(listInstalledAddons(raiz).length === 0, "registro do addon some");

  // --- pai desativado: addon de servidor vai pra mods.disabled ---
  const a2 = path.join(base, "satellite.zip");
  zip(a2, { "SPT_Runtime/user/mods/Satellite/maps/Sandbox_start/meta.json": "{}" });
  r = await installAddonFromArchive(raiz, raiz, a2, { addonId: 244, name: "Satellite map", version: "1.0.0", modId: 3373 });
  check(r.success, "instala addon embrulhado em SPT_Runtime/");
  check(fs.existsSync(path.join(servidorPai, "maps", "Sandbox_start", "meta.json")), "pai desativado: addon vai junto pra mods.disabled");
  check(!fs.existsSync(path.join(raiz, "user", "mods", "Satellite")), "não cria uma cópia ativa do pai");

  // pai reativado depois: remover acha o arquivo no lado novo
  fs.renameSync(servidorPai, path.join(raiz, "user", "mods", "Satellite"));
  r = uninstallAddon(raiz, raiz, 244);
  check(r.success && !fs.existsSync(path.join(raiz, "user", "mods", "Satellite", "maps")), "remove mesmo depois de o pai mudar de pasta");
  check(fs.existsSync(path.join(raiz, "user", "mods", "Satellite", "Satellite.dll")), "pai intacto");

  // --- arquivo solto: não adivinha ---
  const a3 = path.join(base, "preset.zip");
  zip(a3, { "Live_Economic.json": "{}" });
  r = await installAddonFromArchive(raiz, raiz, a3, { addonId: 245, name: "Live Economic", version: "1.0.0" });
  check(!r.success && r.needsManual === true, "arquivo solto pede instalação manual");
  check(!fs.existsSync(path.join(raiz, "Live_Economic.json")), "e não copia nada");

  // --- normalização ---
  check(normalizarRel("BEPINEX\\PLUGINS\\X\\a.txt") === "BepInEx/plugins/X/a.txt", "normaliza BepInEx/plugins");
  check(normalizarRel("User/Mods/X/a") === "user/mods/X/a", "normaliza user/mods");

  // --- escolha da versão pelo pai ---
  const addon: CatalogAddon = {
    id: 1,
    name: "A",
    modId: 9,
    detached: false,
    versions: [
      { id: 1, version: "1.0.0", link: "l1", constraint: "~1.2.0" },
      { id: 2, version: "2.0.0", link: "l2", constraint: ">=1.3.0" }
    ]
  };
  check(escolherVersaoAddon(addon, "1.3.1").recommended?.version === "2.0.0", "pai 1.3.1: versão mais nova");
  let e = escolherVersaoAddon(addon, "1.2.5");
  check(e.recommended?.version === "1.0.0" && e.fitsParent === true, "pai 1.2.5: cai pra versão que aceita");
  e = escolherVersaoAddon(addon, "0.9.0");
  check(e.recommended?.version === "2.0.0" && e.fitsParent === false, "pai velho demais: avisa que não serve");
  e = escolherVersaoAddon(addon, undefined);
  check(e.recommended?.version === "2.0.0" && e.fitsParent === undefined, "versão do pai desconhecida: mais nova, sem aviso");
  check(escolherVersaoAddon({ ...addon, detached: true }, "0.1.0").fitsParent === undefined, "addon desligado do pai: sem aviso");

  // --- marcação por versão (seletor de versão da aba Addons) ---
  const anotado = anotarVersoesAddon(addon, "1.2.5");
  check(anotado.versions.find((x) => x.version === "1.0.0")?.fits === true, "pai 1.2.5: a 1.0.0 (~1.2.0) serve");
  check(anotado.versions.find((x) => x.version === "2.0.0")?.fits === false, "pai 1.2.5: a 2.0.0 (>=1.3.0) não serve");
  check(anotarVersoesAddon(addon, undefined).versions.every((x) => x.fits === undefined), "versão do pai desconhecida: nada marcado");
  check(anotarVersoesAddon({ ...addon, detached: true }, "0.1.0").versions.every((x) => x.fits === undefined), "addon desligado do pai: nada marcado");
  check(
    anotarVersoesAddon({ ...addon, versions: [{ id: 9, version: "3.0.0", link: "l" }] }, "1.0.0").versions[0].fits === true,
    "versão sem faixa declarada: serve"
  );

  fs.rmSync(base, { recursive: true, force: true });
  console.log(falhas === 0 ? "\nTodos os testes de addons passaram." : `\n${falhas} falha(s).`);
  process.exit(falhas === 0 ? 0 : 1);
})();
