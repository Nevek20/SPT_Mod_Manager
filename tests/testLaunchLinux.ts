/** Iniciar servidor/launcher no Linux (ver electron/launch.ts). */
import path from "path";
import { spawn } from "child_process";
import { argsTerminal, encontrarTerminal, comandoIniciarLinux, ambienteSemAppImage, aguardarTerminal } from "../electron/launch";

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

const S = "/mnt/data/games/SPT/SPT_Runtime/SPT.Server.Linux";
const L = "/mnt/data/games/SPT/SPT_Runtime/SPT.Launcher.Linux";

console.log("\nargumentos de cada terminal");
check("kitty recebe o comando direto", argsTerminal("/usr/bin/kitty", S), [S]);
check("gnome-terminal usa --", argsTerminal("/usr/bin/gnome-terminal", S), ["--", S]);
check("konsole usa -e", argsTerminal("konsole", S), ["-e", S]);
check("wezterm usa start com a pasta", argsTerminal("/usr/bin/wezterm", S), ["start", "--cwd", path.dirname(S), "--", S]);
check("terminal desconhecido usa -e", argsTerminal("/opt/weird-term", S), ["-e", S]);
const comEspaco = "/home/u/Игры/SPT Tarkov/SPT_Runtime/SPT.Server.Linux";
check("caminho com espaço e cirílico continua um argumento só", argsTerminal("kitty", comEspaco), [comEspaco]);

console.log("\nescolha do terminal");
check(
  "$TERMINAL vem primeiro, só o 1º token",
  encontrarTerminal({ TERMINAL: "foot --server" }, (n) => (n === "foot" ? "/usr/bin/foot" : null)),
  "/usr/bin/foot"
);
check(
  "$TERMINAL não instalado cai na lista",
  encontrarTerminal({ TERMINAL: "ghostty" }, (n) => (n === "xterm" ? "/usr/bin/xterm" : null)),
  "/usr/bin/xterm"
);
check(
  "ordem da lista",
  encontrarTerminal({}, (n) => (n === "konsole" || n === "kitty" ? "/usr/bin/" + n : null)),
  "/usr/bin/konsole"
);
check("nenhum terminal", encontrarTerminal({}, () => null), null);

console.log("\ncomando de inicialização");
check("launcher abre direto", comandoIniciarLinux(L, false, "/usr/bin/kitty"), { file: L, args: [], verbatim: false, semTerminal: false });
check("servidor abre no terminal", comandoIniciarLinux(S, true, "/usr/bin/kitty"), {
  file: "/usr/bin/kitty",
  args: [S],
  verbatim: false,
  semTerminal: false
});
check("servidor sem terminal roda em segundo plano", comandoIniciarLinux(S, true, null), { file: S, args: [], verbatim: false, semTerminal: true });

console.log("\nambiente do AppImage não vaza pros filhos");
check(
  "tira APPDIR/APPIMAGE e entradas de dentro da montagem",
  ambienteSemAppImage({
    APPDIR: "/tmp/.mount_X",
    APPIMAGE: "/a.AppImage",
    LD_LIBRARY_PATH: "/tmp/.mount_X/usr/lib:/usr/lib",
    PATH: "/tmp/.mount_X/usr/bin:/usr/bin",
    HOME: "/home/u"
  }),
  { LD_LIBRARY_PATH: "/usr/lib", PATH: "/usr/bin", HOME: "/home/u" }
);
check("fora do AppImage não mexe", ambienteSemAppImage({ LD_LIBRARY_PATH: "/tmp/.mount_X/usr/lib" }), { LD_LIBRARY_PATH: "/tmp/.mount_X/usr/lib" });
check("variável que esvazia some", ambienteSemAppImage({ APPDIR: "/tmp/.mount_X", LD_LIBRARY_PATH: "/tmp/.mount_X/usr/lib" }), {});

/** Resultado de aguardarTerminal num processo de verdade. */
async function resultado(args: string[], ms: number): Promise<string> {
  const filho = spawn(args[0], args.slice(1), { stdio: "ignore", detached: true });
  try {
    await aguardarTerminal(filho, path.basename(args[0]), ms);
    return "ok";
  } catch (e) {
    return (e as Error).message;
  }
}

(async () => {
  console.log("\nterminal que abre e morre não conta como sucesso");
  check("saiu com erro logo", await resultado(["/bin/sh", "-c", "exit 3"], 1500), "Couldn't open the terminal (sh exited with code 3).");
  check("cliente que sai com 0 (gnome-terminal entrega pro servidor)", await resultado(["/bin/sh", "-c", "exit 0"], 1500), "ok");
  check("continua aberto passado o prazo", await resultado(["/bin/sleep", "3"], 300), "ok");
  check("binário que não existe", (await resultado(["/nonexistent/term"], 300)).includes("ENOENT"), true);

  console.log(`\n${ok} ok, ${fail} falhas\n`);
  process.exit(fail ? 1 : 0);
})();
