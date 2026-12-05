/**
 * Espera do "drain" durante o download (ver baixar em electron/modManager.ts).
 *
 * O bug: cada espera pendurava um ouvinte de "error" no stream de escrita e
 * nunca tirava. Num mod grande o disco fica pra trás da rede muitas vezes, e
 * passando de 10 o Node avisa "MaxListenersExceededWarning: Possible
 * EventEmitter memory leak detected. 11 error listeners added to [WriteStream]".
 */
import { PassThrough } from "stream";
import { _esperarDrenar as esperarDrenar } from "../electron/modManager";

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

(async () => {
  console.log("\nesperas seguidas não acumulam ouvintes");
  const stream = new PassThrough();
  const base = { error: stream.listenerCount("error"), drain: stream.listenerCount("drain") };
  for (let i = 0; i < 20; i++) {
    const espera = esperarDrenar(stream);
    stream.emit("drain");
    await espera;
  }
  check("error: nenhum ouvinte sobrando", stream.listenerCount("error"), base.error);
  check("drain: nenhum ouvinte sobrando", stream.listenerCount("drain"), base.drain);

  console.log("\nerro no meio da espera");
  const comErro = new PassThrough();
  const espera = esperarDrenar(comErro);
  comErro.emit("error", new Error("ENOSPC: no space left on device"));
  let mensagem = "";
  try {
    await espera;
  } catch (e) {
    mensagem = (e as Error).message;
  }
  check("rejeita com o erro do disco", mensagem, "ENOSPC: no space left on device");
  check("e não deixa ouvinte de drain", comErro.listenerCount("drain"), 0);

  console.log(`\n${ok} ok, ${fail} falhas\n`);
  process.exit(fail ? 1 : 0);
})();
