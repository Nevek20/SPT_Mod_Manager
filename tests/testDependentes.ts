// Aviso "X precisa de Y" antes de desativar/remover (src/dependents.ts).
import { dependentesAfetados, type ModComDeps } from "../src/dependents";

let falhas = 0;
function check(cond: boolean, msg: string) {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${msg}`);
  if (!cond) falhas++;
}

const lib: ModComDeps = { id: "WTT-ContentBackport", name: "WTT-ContentBackport", type: "server", enabled: true, guid: "com.wtt.contentbackport" };
const scorpion: ModComDeps = { id: "Scorpion", name: "Scorpion", type: "server", enabled: true, guid: "com.x.scorpion", requiresGuids: ["com.wtt.contentbackport"] };
const gambler: ModComDeps = { id: "Gambler", name: "Gambler", type: "server", enabled: true, guid: "com.x.gambler", requiresGuids: ["COM.WTT.ContentBackport"] };
const desligado: ModComDeps = { id: "Velho", name: "Velho", type: "server", enabled: false, requiresGuids: ["com.wtt.contentbackport"] };
const solto: ModComDeps = { id: "Solto", name: "Solto", type: "client", enabled: true, guid: "com.x.solto" };
const todos = [lib, scorpion, gambler, desligado, solto];

let r = dependentesAfetados([lib], todos);
check(r.length === 1 && r[0].alvo === "WTT-ContentBackport", "biblioteca com dependentes gera um aviso");
check(r[0]?.dependentes.join() === "Gambler,Scorpion", "lista os ativos que exigem (GUID sem diferenciar maiúsculas), em ordem");
check(!r[0]?.dependentes.includes("Velho"), "dependente já desativado não conta");

check(dependentesAfetados([solto], todos).length === 0, "mod que ninguém exige: sem aviso");
check(dependentesAfetados([lib, scorpion, gambler], todos).length === 0, "dependentes saindo no mesmo lote: sem aviso");
r = dependentesAfetados([lib, scorpion], todos);
check(r.length === 1 && r[0].dependentes.join() === "Gambler", "lote parcial: só avisa de quem fica");

// Outra cópia ativa do mesmo GUID continua atendendo.
const copia: ModComDeps = { id: "WTT-ContentBackport-2", name: "WTT-ContentBackport-2", type: "server", enabled: true, guid: "com.wtt.contentbackport" };
check(dependentesAfetados([lib], [...todos, copia]).length === 0, "outra cópia ativa do mesmo GUID: sem aviso");

// Pacote de duas partes: desativar a metade servidor leva a de client junto.
const libServer: ModComDeps = { id: "Lib", name: "Lib", type: "server", enabled: true, packageId: "p1" };
const libClient: ModComDeps = { id: "Lib.dll", name: "Lib (client)", type: "client", enabled: true, guid: "com.lib.client", packageId: "p1" };
const usaClient: ModComDeps = { id: "Usa.dll", name: "Usa", type: "client", enabled: true, guid: "com.usa", requiresGuids: ["com.lib.client"] };
r = dependentesAfetados([libServer], [libServer, libClient, usaClient]);
check(r.length === 1 && r[0].alvo === "Lib" && r[0].dependentes.join() === "Usa", "parte irmã do pacote conta, com o nome de quem foi clicado");

// Mod que exige a si mesmo não reclama de si.
check(dependentesAfetados([scorpion], todos).length === 0, "ninguém exige o Scorpion: sem aviso");

console.log(falhas === 0 ? "\nTodos os testes de dependentes passaram." : `\n${falhas} falha(s).`);
process.exit(falhas === 0 ? 0 : 1);
