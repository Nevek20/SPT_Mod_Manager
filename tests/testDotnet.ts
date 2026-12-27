/**
 * Leitor de DLL (electron/dotnet.ts), com DLLs feitos pelo compilador C# de verdade
 * (fonte em tests/fixtures/mods.cs). Cada um repete um jeito real de escrever o
 * metadata que o leitor antigo, por texto, lia errado ou não lia.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { lerAssembly } from "../electron/dotnet";
import { readDllModMetadata, scanMods } from "../electron/modManager";

let falhas = 0;
function check(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : `\n         esperado ${JSON.stringify(want)}\n         obtido   ${JSON.stringify(got)}`}`);
  if (!ok) falhas++;
}

const PASTA = path.join(__dirname, "fixtures");
const dll = (nome: string) => path.join(PASTA, `${nome}.dll`);
const ler = (nome: string, lado: "client" | "server") => readDllModMetadata(dll(nome), lado);
const id = (m: ReturnType<typeof ler>) => [m.guid, m.name, m.version];

console.log("client");
const c40 = ler("Client40", "client");
check("identidade sai do [BepInPlugin]", id(c40), ["com.teste.quarenta", "Cliente 4.0", "1.2.3"]);
check("BepInEx 5: versão da dependência é a mínima", c40.dependencies, [
  { guid: "com.teste.minima", constraint: ">=2.1.0" },
  { guid: "com.teste.dura", constraint: "*" }
]);
check("dependência opcional fica separada", c40.optionalDependencies, ["com.teste.opcional"]);
check("SPT 4.0: os DLLs dele ainda eram 1.0.0", [c40.clientLoader, c40.sptVersion], ["mono", "<4.1"]);
const c41 = ler("Client41", "client");
check("com duas referências, vale a mais alta (igual ao SPT)", [c41.clientLoader, c41.sptVersion], ["mono", "4.1"]);
const c50 = ler("Client50", "client");
check("GUID que começa com número e sem ponto", c50.guid, "7teste");
check("nome com mais de 127 letras sai inteiro", [c50.name!.length > 127, c50.name!.endsWith(" fim")], [true, true]);
check("BepInEx 6: a dependência já é uma faixa", c50.dependencies, [
  { guid: "com.teste.faixa", constraint: "~2.0.0" },
  { guid: "com.teste.exata", constraint: "1.5.0" }
]);
check("SPT 5.0", [c50.clientLoader, c50.sptVersion], ["il2cpp", "5.0"]);
const sem = ler("ClientSemSpt", "client");
check("sem referência ao SPT: sabe a geração, não a versão", [sem.guid, sem.clientLoader, sem.sptVersion], ["com.teste.semspt", "mono", undefined]);
check("biblioteca auxiliar não vira mod", ler("Ajudante40", "client"), {});

console.log("\nserver");
const fika = ler("ServerFika", "server");
check("nome antes do GUID, os dois iguais e sem ponto (Fika)", [...id(fika), fika.author, fika.sptVersion], ["Fika", "Fika", "3.0.0", "Fika", "~5.0.0"]);
check("dependências com a faixa de cada uma", fika.dependencies, [
  { guid: "com.teste.lib", constraint: "~1.4.0" },
  { guid: "com.teste.livre", constraint: "*" }
]);
check("incompatibilidades", fika.incompatibilities, ["com.teste.briga", "com.teste.outra"]);
const num = ler("ServerNumeros", "server");
check("versão escrita como new(2, 1, 12), textos direto no get", [...id(num), num.sptVersion], ["com.teste.numeros", "Numeros", "2.1.12", "~4.1.0"]);
const doAsm = ler("ServerAssembly", "server");
check("versão tirada do próprio assembly", [...id(doAsm), doAsm.sptVersion], ["com.teste.doassembly", "Do Assembly", "3.4.5", ">=4.1.0 <5.0.0"]);

console.log("\nbiblioteca que não é mod");
{
  const jogo = fs.mkdtempSync(path.join(os.tmpdir(), "dotnet-"));
  const plugins = path.join(jogo, "BepInEx", "plugins");
  const poe = (origem: string, ...destino: string[]) => {
    fs.mkdirSync(path.dirname(path.join(plugins, ...destino)), { recursive: true });
    fs.copyFileSync(dll(origem), path.join(plugins, ...destino));
  };
  poe("Biblioteca", "Mod.Net.dll");
  poe("Ajudante40", "SemVersao.dll");
  poe("Biblioteca", "SoBiblioteca", "SoBiblioteca.dll");
  poe("Biblioteca", "ComPlugin", "ComPlugin.dll");
  poe("Client41", "ComPlugin", "Plugin.dll");
  const lista = scanMods(jogo, jogo).map((m) => `${m.id} ${m.version ?? "-"} ${m.guid ?? "-"}`).sort();
  check("vale a versão do arquivo, menos o 1.0.0 que o C# põe sozinho; com um plugin do lado, vale o plugin", lista, [
    "ComPlugin 1.0.0 com.teste.quarentaeum",
    "Mod.Net.dll 6.0.5 -",
    "SemVersao.dll - -",
    "SoBiblioteca 6.0.5 -"
  ]);
  fs.rmSync(jogo, { recursive: true, force: true });
}

console.log("\narquivo ruim");
const inteiro = fs.readFileSync(dll("ServerFika"));
check("nativo, vazio ou só o cabeçalho: null, sem erro", [Buffer.alloc(0), Buffer.from("MZ"), Buffer.alloc(4096, 0x41)].map(lerAssembly), [null, null, null]);
let quebrou = 0;
for (let n = 0; n < inteiro.length; n += 37) {
  const cortado = inteiro.subarray(0, n);
  const mexido = Buffer.from(inteiro);
  mexido.writeUInt32LE(0xffffffff, Math.min(n, inteiro.length - 4));
  try {
    lerAssembly(cortado);
    lerAssembly(mexido);
  } catch {
    quebrou++;
  }
}
check("cortado ou corrompido em qualquer ponto: nunca lança erro", quebrou, 0);

console.log(falhas ? `\n${falhas} FALHARAM` : "\nLeitor de DLL OK");
process.exit(falhas ? 1 : 0);
