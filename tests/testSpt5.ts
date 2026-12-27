/**
 * SPT 5.0: o client dele mudou de lugar (BepInEx/plugins/sptushonka) e de base
 * (IL2CPP com BepInEx 6). Cobre o que isso muda no app:
 *   - o núcleo novo não é mod: não aparece na lista, não desativa, não é removido
 *     nem sobrescrito por um pacote;
 *   - mod de client feito pra outro SPT é avisado com o que acontece de verdade;
 *   - a versão escolhida à mão e o seletor acompanham a troca do SPT.
 * Os DLLs de tests/fixtures vieram do compilador C# (ver mods.cs lá).
 */
import fs from "fs";
import os from "os";
import path from "path";
import AdmZip from "adm-zip";
import {
  compatibilidadeComSpt,
  detectSptSemver,
  efeitoNoClient,
  escolhaAindaVale,
  getForgeSptVersions,
  installModFromArchive,
  isProtectedInstancePath,
  readDllModMetadata,
  scanMods,
  toggleMod,
  uninstallMod
} from "../electron/modManager";
import { checkInstallation } from "../electron/health";
import { setHttpFetch } from "../electron/http";
import { selosDeOutroSpt } from "../src/modTree";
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

  console.log("\nmod de client feito pra outro SPT");
  const VERSOES = ["4.0.13", "4.1.2", "4.1.3", "4.1.7", "5.0.0", "5.0.4", "5.1.0"];
  const efeitos = (nome: string) => {
    const m = readDllModMetadata(path.join(__dirname, "fixtures", `${nome}.dll`), "client");
    return VERSOES.map((v) => efeitoNoClient(m, v) ?? "-").join(" ");
  };
  //                                                4.0.13  4.1.2   4.1.3      4.1.7      5.0.0   5.0.4   5.1.0
  check("do 4.0", efeitos("Client40"), "- - game-exits game-exits ignored ignored ignored");
  check("do 4.1", efeitos("Client41"), "- - - - ignored ignored ignored");
  check("do 5.0", efeitos("Client50"), "ignored ignored ignored ignored - - game-exits");
  check("sem referência ao SPT", efeitos("ClientSemSpt"), "- - - - ignored ignored ignored");
  check("sem saber a versão instalada, não diz nada", efeitoNoClient({ sptVersion: "4.0", clientLoader: "mono" }, undefined), undefined);

  const mod = (type: "client" | "server", sptVersion: string, clientLoader?: "mono" | "il2cpp") => ({ type, sptVersion, clientLoader }) as ModInfo;
  check("4.0 no 4.1.2 costuma funcionar: sem selo", compatibilidadeComSpt(mod("client", "<4.1", "mono"), "4.1.2"), { sptCompatibility: "unknown" });
  check("na versão certa", compatibilidadeComSpt(mod("client", "4.1", "mono"), "4.1.7"), { sptCompatibility: "compatible" });
  check("errado", compatibilidadeComSpt(mod("client", "4.1", "mono"), "5.0.0"), { sptCompatibility: "incompatible", clientSptEffect: "ignored" });
  check("mod de servidor segue a regra do servidor", compatibilidadeComSpt(mod("server", "~4.1.0"), "5.0.0"), { sptCompatibility: "incompatible" });

  const parte = (type: "client" | "server", extra: Partial<ModInfo>) => ({ ...mod(type, "4.1"), ...extra }) as never;
  check(
    "linha de pacote mostra o problema de cada parte, sem repetir",
    selosDeOutroSpt([
      parte("client", { sptCompatibility: "incompatible", clientSptEffect: "ignored" }),
      parte("client", { sptCompatibility: "incompatible", clientSptEffect: "ignored" }),
      parte("server", { sptCompatibility: "incompatible", sptVersion: "~4.1.0" }),
      parte("server", { sptCompatibility: "compatible" })
    ]),
    [{ efeito: "Ignored", declared: "4.1" }, { efeito: "Server", declared: "~4.1.0" }]
  );

  console.log("\nchecagem da instalação");
  {
    const mods = {
      "BepInEx/plugins/Velho/Client41.dll": fixture("Client41"),
      "BepInEx/plugins/Novo/Client50.dll": fixture("Client50"),
      "BepInEx/plugins/DasDuas/il2cpp/Client50.dll": fixture("Client50"),
      "BepInEx/plugins/DasDuas/mono/Client41.dll": fixture("Client41"),
      "BepInEx/plugins/ClientSemSpt.dll": fixture("ClientSemSpt"),
      "BepInEx/plugins/Nativo/lib.dll": Buffer.from("não é .NET"),
      "BepInEx/plugins.disabled/Client40.dll": fixture("Client40")
    };
    const { jogo, srv } = instancia("5.0.0", { ...NUCLEO_5, ...mods });
    const ignorados = checkInstallation(jogo, srv).filter((p) => p.kind.startsWith("client-ig") || p.kind.startsWith("client-game"));
    check(
      "5.0: diz quais não carregam, sem o pacote que serve nos dois e sem os desativados",
      ignorados.map((p) => [p.kind, p.severity, p.params, p.paths]),
      [["client-ignored", "warning", { count: "2", version: "5.0.0" }, ["BepInEx/plugins/ClientSemSpt.dll", "BepInEx/plugins/Velho"]]]
    );
    const naLista = scanMods(jogo, srv).filter((m) => compatibilidadeComSpt(m, "5.0.0").clientSptEffect);
    check("a lista concorda (e marca o desativado, antes de a pessoa ligar)", naLista.map((m) => `${m.id} ${m.enabled}`).sort(), [
      "Client40.dll false",
      "ClientSemSpt.dll true",
      "Velho true"
    ]);
    const dasDuas = scanMods(jogo, srv).find((m) => m.id === "DasDuas")!;
    check("pacote com um plugin pra cada SPT: sem selo em nenhum dos dois", ["4.1.7", "5.0.0"].map((v) => compatibilidadeComSpt(dasDuas, v).clientSptEffect ?? "-"), ["-", "-"]);
  }
  {
    const { jogo, srv } = instancia("4.1.7", {
      "BepInEx/plugins/spt/spt-core.dll": comVersao("4.1.7"),
      "BepInEx/plugins/Client40.dll": fixture("Client40"),
      "BepInEx/plugins/Certo/Client41.dll": fixture("Client41"),
      "BepInEx/plugins/Certo/libs/velhas/x/Ajudante40.dll": fixture("Ajudante40")
    });
    check(
      "4.1.7: acha também o auxiliar velho escondido num mod certo, que fecha o jogo igual",
      checkInstallation(jogo, srv).map((p) => [p.kind, p.severity, p.params, p.paths]),
      [
        [
          "client-game-exits",
          "error",
          { count: "2", version: "4.1.7" },
          ["BepInEx/plugins/Certo/libs/velhas/x/Ajudante40.dll (SPT <4.1)", "BepInEx/plugins/Client40.dll (SPT <4.1)"]
        ]
      ]
    );
    check("DLL solto também diz de quem depende", scanMods(jogo, srv).find((m) => m.id === "Client40.dll")?.requiresGuids, ["com.teste.minima", "com.teste.dura"]);
  }

  console.log("\nversão escolhida à mão");
  check("a escolha sobrevive a reabrir o app", escolhaAindaVale("4.0.13", "4.1.7", "4.1.7"), true);
  check("cai quando o SPT da pasta muda", escolhaAindaVale("4.1.6", "4.1.7", "5.0.0"), false);
  check("config antiga (sem o registro): cai se a versão maior mudou", escolhaAindaVale("4.1.6", null, "5.0.0"), false);
  check("config antiga: fica se pode ter sido de propósito", escolhaAindaVale("4.0.13", null, "4.1.7"), true);
  check("não deu pra ler o SPT: não descarta", [escolhaAindaVale("4.1.6", "4.1.7", undefined), escolhaAindaVale("4.1.6", null, undefined)], [true, true]);

  console.log("\nseletor de versão");
  const v = (version: string) => {
    const [version_major, version_minor, version_patch] = version.split(".").map(Number);
    return { version, mod_count: 1, version_major, version_minor, version_patch };
  };
  const paginas = [[v("4.1.6"), v("3.9.0"), v("3.10.0")], [v("4.1.6"), v("4.1.7"), v("5.0.0")]];
  const pedidos: string[] = [];
  let segundaFalha = false;
  setHttpFetch(async (url) => {
    const n = Number(new URL(String(url)).searchParams.get("page"));
    pedidos.push(String(url));
    if (n === 2 && segundaFalha) return new Response("", { status: 500 });
    return new Response(JSON.stringify({ data: paginas[n - 1], meta: { last_page: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  });
  check("lê todas as páginas, a mais nova primeiro, sem repetir", (await getForgeSptVersions()).map((x) => x.version), ["5.0.0", "4.1.7", "4.1.6", "3.10.0", "3.9.0"]);
  check("pede da mais nova pra mais velha", pedidos.every((u) => new URL(u).searchParams.get("sort") === "-version"), true);
  segundaFalha = true;
  check("se a segunda página falhar, fica com a primeira", (await getForgeSptVersions()).map((x) => x.version), ["4.1.6", "3.10.0", "3.9.0"]);

  for (const p of pastas) fs.rmSync(p, { recursive: true, force: true });
  console.log(falhas ? `\n${falhas} FALHARAM` : "\nSPT 5 OK");
  process.exit(falhas ? 1 : 0);
})();
