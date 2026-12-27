// Builds por versão do SPT (sp-mod.com): uma versão de mod com um arquivo por
// faixa de SPT. O app tem que baixar o build da versão do SPT da instância, e
// não o primeiro (que era o que o `link` da versão entregava).
import { setHttpFetch } from "../electron/http";
import { aplicarBuilds, escolherBuild, configurarVersaoSptParaBuilds, resolveVersionDownloadLink } from "../electron/modManager";

let falhas = 0;
function check(cond: boolean, msg: string) {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${msg}`);
  if (!cond) falhas++;
}

// Formato real da API (Volcano's Subtitle 2.4.2, dezembro de 2026).
function versaoVolcano() {
  return {
    id: 17578,
    version: "2.4.2",
    link: "https://sp-mod.com/mod/download/3586/volcanos-subtitle/2.4.2",
    content_length: 6832594,
    spt_version_constraint: "~4.1 || ~4.0.13 || ~3.11",
    builds: [
      { id: 32793, link: "https://sp-mod.com/mod/download/3586/volcanos-subtitle/2.4.2/32793", content_length: 6832594, spt_version_constraint: "~4.1" },
      { id: 32794, link: "https://sp-mod.com/mod/download/3586/volcanos-subtitle/2.4.2/32794", content_length: 6823245, spt_version_constraint: "~4.0.13" },
      { id: 32795, link: "https://sp-mod.com/mod/download/3586/volcanos-subtitle/2.4.2/32795", content_length: 6823223, spt_version_constraint: "~3.11" }
    ]
  };
}

// --- escolha do build ---
check(escolherBuild(versaoVolcano().builds, "4.1.6")?.id === 32793, "SPT 4.1.6 -> build ~4.1");
check(escolherBuild(versaoVolcano().builds, "4.0.14")?.id === 32794, "SPT 4.0.14 -> build ~4.0.13");
check(escolherBuild(versaoVolcano().builds, "3.11.4")?.id === 32795, "SPT 3.11.4 -> build ~3.11");
check(escolherBuild(versaoVolcano().builds, "4.0.5") === undefined, "SPT 4.0.5 -> nenhum build serve");
check(escolherBuild(versaoVolcano().builds, undefined) === undefined, "versão do SPT desconhecida -> não escolhe");

// --- reescrita da resposta ---
let resposta: any = { success: true, data: [{ id: 3586, versions: [versaoVolcano()] }] };
aplicarBuilds(resposta, "4.0.14");
let v = resposta.data[0].versions[0];
check(v.link.endsWith("/32794"), "link da versão passa a ser o do build 4.0.13");
check(v.spt_version_constraint === "~4.0.13", "faixa passa a ser a do build (não a junção)");
check(v.content_length === 6823245, "tamanho passa a ser o do build");

resposta = { data: [{ versions: [versaoVolcano()] }] };
aplicarBuilds(resposta, "4.0.5");
v = resposta.data[0].versions[0];
check(v.link.endsWith("/2.4.2") && v.spt_version_constraint.includes("||"), "sem build que sirva: fica como veio (e a junção já marca incompatível)");

resposta = { data: [{ versions: [versaoVolcano()] }] };
aplicarBuilds(resposta, undefined);
check(resposta.data[0].versions[0].link.endsWith("/2.4.2"), "sem versão do SPT: não mexe");

const umBuild = {
  version: "0.8.1",
  link: "https://sp-mod.com/mod/download/2851/spt-mod-manager/0.8.1",
  spt_version_constraint: "4.1.x",
  builds: [{ id: 16257, link: "https://sp-mod.com/mod/download/2851/spt-mod-manager/0.8.1/16257", spt_version_constraint: "4.1.x" }]
};
aplicarBuilds(umBuild, "4.1.6");
check(umBuild.link.endsWith("/0.8.1"), "versão com um build só continua com o link de sempre");

// --- ponta a ponta: a resposta da fonte já chega com o build certo ---
setHttpFetch(async () => new Response(JSON.stringify({ success: true, data: [{ id: 3586, versions: [versaoVolcano()] }] }), { status: 200 }));
(async () => {
  configurarVersaoSptParaBuilds(() => "4.0.14");
  check((await resolveVersionDownloadLink(3586, "2.4.2"))?.endsWith("/32794") === true, "link resolvido pela API: build da instância 4.0.14");
  configurarVersaoSptParaBuilds(() => "3.11.4");
  check((await resolveVersionDownloadLink(3586, "2.4.2"))?.endsWith("/32795") === true, "trocar a versão do SPT troca o build");
  configurarVersaoSptParaBuilds(null);
  check((await resolveVersionDownloadLink(3586, "2.4.2"))?.endsWith("/2.4.2") === true, "sem instância: link da versão, como antes");

  console.log(falhas === 0 ? "\nTodos os testes de builds passaram." : `\n${falhas} falha(s).`);
  process.exit(falhas === 0 ? 0 : 1);
})();
