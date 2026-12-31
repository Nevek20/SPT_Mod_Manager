/** Layout da janela: o que se grava ao fechar é o que volta na abertura. */
import { parseWindowLayout, snapshotFromNormalBounds } from "../electron/windowLayout";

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

console.log("layout da janela");
{
  check("vazio", parseWindowLayout(null), { width: 1100, height: 750, maximized: false, fullscreen: false });
  const salvo = parseWindowLayout({
    x: 10,
    y: 20,
    width: 1600,
    height: 900,
    maximized: false,
    fullscreen: true
  });
  check("fullscreen volta", salvo.fullscreen, true);
  check("tamanho normal", { w: salvo.width, h: salvo.height, x: salvo.x, y: salvo.y }, { w: 1600, h: 900, x: 10, y: 20 });
  check(
    "fora da tela perde posição",
    parseWindowLayout({ x: -8000, y: -8000, width: 1100, height: 750, fullscreen: true }, { x: 0, y: 0, width: 1920, height: 1080 }).x,
    undefined
  );
  check("tamanho inválido vira o padrão", parseWindowLayout({ width: 12, height: 12 }).width, 1100);
  const snap = snapshotFromNormalBounds({ x: 1.6, y: 2.4, width: 800, height: 600 }, { maximized: true, fullscreen: true });
  check("snapshot arredonda e guarda os dois modos", snap, {
    x: 2,
    y: 2,
    width: 800,
    height: 600,
    maximized: true,
    fullscreen: true
  });
}

console.log(`\n${ok} ok, ${fail} fail`);
if (fail) process.exit(1);
