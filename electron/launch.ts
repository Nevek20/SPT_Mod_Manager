/**
 * Iniciar o servidor e o launcher do SPT.
 *
 * A 1ª versão usava spawn(exe, { detached: true }). No Windows o libuv traduz
 * "detached" em DETACHED_PROCESS, que cria o processo SEM console nenhum. O
 * launcher é um app de janela e não liga pra isso, mas o SPT.Server.exe é de
 * console: sem console ele fecha na hora ou fica rodando invisível, sem log.
 * Era exatamente o relato: o launcher abria e o servidor não.
 *
 * Agora vai pelo "start" do cmd, que é o que o Explorer faz no clique duplo:
 * console próprio, pasta de trabalho certa e processo independente do app.
 */
import fs from "fs";
import path from "path";
import { execFile, spawn, ChildProcess } from "child_process";

export interface ComandoIniciar {
  file: string;
  args: string[];
  verbatim: boolean;
}

/** Monta o comando. Separado pra dar pra testar sem Windows. */
export function comandoIniciar(exe: string, plataforma: NodeJS.Platform = process.platform, comspec = process.env.ComSpec): ComandoIniciar {
  if (plataforma !== "win32") return { file: exe, args: [], verbatim: false };
  // Aspas não existem em nome de arquivo no Windows; se aparecerem, é
  // tentativa de injetar comando, e não segue.
  if (exe.includes('"')) throw new Error("Invalid executable path.");
  const pasta = path.win32.dirname(exe);
  // /s faz o cmd tirar só as aspas de fora e manter o resto como está. O
  // primeiro "" é o título da janela (o start trata o 1º argumento entre
  // aspas como título). /D define a pasta de trabalho: o servidor procura
  // SPT_Data e user/ relativos a ela.
  return {
    file: comspec || "cmd.exe",
    args: ["/d", "/s", "/c", `"start "" /D "${pasta}" "${exe}""`],
    verbatim: true
  };
}

// --- Linux ---
//
// O mesmo problema do Windows, com outra cara: o SPT.Server.Linux é de console, e
// spawnado com detached + stdio ignorado ele roda sem janela nenhuma — o usuário
// não vê o log nem sabe se subiu. O .desktop que o SPT Installer cria usa
// Terminal=true; aqui a gente faz o equivalente abrindo um emulador de terminal.
// O launcher é app de janela e vai direto.

/** Procurados nesta ordem quando $TERMINAL não está definido ou não existe. */
export const TERMINAIS_CONHECIDOS = [
  "xdg-terminal-exec",
  "x-terminal-emulator",
  "konsole",
  "gnome-terminal",
  "ptyxis",
  "kitty",
  "alacritty",
  "foot",
  "wezterm",
  "xfce4-terminal",
  "xterm"
];

/** Caminho do terminal a usar, ou null se não há nenhum. noPath resolve um nome no PATH. */
export function encontrarTerminal(env: NodeJS.ProcessEnv, noPath: (nome: string) => string | null): string | null {
  const preferido = env.TERMINAL?.trim().split(/\s+/)[0];
  if (preferido) {
    const achado = noPath(preferido);
    if (achado) return achado;
  }
  for (const nome of TERMINAIS_CONHECIDOS) {
    const achado = noPath(nome);
    if (achado) return achado;
  }
  return null;
}

/** Argumentos pra o terminal executar o exe. O exe é sempre um argumento só, sem shell. */
export function argsTerminal(terminal: string, exe: string): string[] {
  switch (path.basename(terminal)) {
    case "xdg-terminal-exec":
    case "kitty":
    case "foot":
      return [exe];
    case "gnome-terminal":
    case "ptyxis":
      return ["--", exe];
    case "wezterm":
      // O wezterm abre na pasta dele, não na herdada; o servidor procura SPT_Data e user/ relativos à pasta de trabalho.
      return ["start", "--cwd", path.dirname(exe), "--", exe];
    case "xfce4-terminal":
      return ["-x", exe];
    default:
      // konsole, alacritty, xterm, x-terminal-emulator e o que vier no $TERMINAL: -e é a convenção.
      return ["-e", exe];
  }
}

export function comandoIniciarLinux(exe: string, ehConsole: boolean, terminal: string | null): ComandoIniciar & { semTerminal: boolean } {
  if (!ehConsole || !terminal) return { file: exe, args: [], verbatim: false, semTerminal: ehConsole && !terminal };
  return { file: terminal, args: argsTerminal(terminal, exe), verbatim: false, semTerminal: false };
}

const VARIAVEIS_DE_CAMINHO = [
  "LD_LIBRARY_PATH",
  "PATH",
  "XDG_DATA_DIRS",
  "GSETTINGS_SCHEMA_DIR",
  "QT_PLUGIN_PATH",
  "PYTHONPATH",
  "PERLLIB",
  "GST_PLUGIN_SYSTEM_PATH"
];

/**
 * Rodando de dentro de um AppImage, o ambiente aponta pra montagem dele
 * (/tmp/.mount_xxx): bibliotecas, PATH, dados. Um terminal ou o servidor que
 * herdassem isso carregariam as libs do AppImage no lugar das do sistema — e
 * quebrariam quando o app fechasse e a montagem sumisse. Os filhos recebem o
 * ambiente como ele era antes do AppImage.
 */
export function ambienteSemAppImage(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const limpo: NodeJS.ProcessEnv = { ...env };
  const appdir = env.APPDIR;
  if (!appdir) return limpo;
  for (const v of ["APPDIR", "APPIMAGE", "ARGV0", "OWD"]) delete limpo[v];
  for (const v of VARIAVEIS_DE_CAMINHO) {
    const valor = limpo[v];
    if (valor === undefined) continue;
    const resto = valor.split(":").filter((p) => p && !p.startsWith(appdir));
    if (resto.length) limpo[v] = resto.join(":");
    else delete limpo[v];
  }
  return limpo;
}

function noPathDoSistema(nome: string): string | null {
  if (nome.includes("/")) {
    try {
      fs.accessSync(nome, fs.constants.X_OK);
      return nome;
    } catch {
      return null;
    }
  }
  for (const pasta of (process.env.PATH ?? "").split(":")) {
    if (!pasta) continue;
    const candidato = path.join(pasta, nome);
    try {
      fs.accessSync(candidato, fs.constants.X_OK);
      if (fs.statSync(candidato).isFile()) return candidato;
    } catch {
      // não está nesta pasta
    }
  }
  return null;
}

/**
 * O "spawn" só diz que o exec deu certo. Um terminal que não aceita os
 * argumentos, ou que não acha o display, abre e morre na hora — e o usuário
 * veria "Iniciando o servidor..." sem janela nenhuma. Então espera um pouco:
 * sair com código diferente de 0 nesse tempo é falha. Sair com 0 é normal
 * (o gnome-terminal entrega a janela pro servidor dele e o cliente sai).
 */
export function aguardarTerminal(filho: ChildProcess, nome: string, ms = 1500): Promise<void> {
  return new Promise((resolve, reject) => {
    let iniciou = false;
    let terminou = false;
    const fim = (erro?: Error) => {
      if (terminou) return;
      terminou = true;
      clearTimeout(prazo);
      filho.unref();
      if (erro) reject(erro);
      else resolve();
    };
    const prazo = setTimeout(() => fim(), ms);
    filho.once("spawn", () => {
      iniciou = true;
    });
    filho.once("error", (err) => fim(err));
    filho.once("exit", (codigo) => {
      if (!iniciou) return; // o "error" já cuida
      if (codigo !== 0 && codigo !== null) fim(new Error(`Couldn't open the terminal (${nome} exited with code ${codigo}).`));
      else fim();
    });
  });
}

/** ehConsole: o exe precisa de uma janela de console (o servidor). Só faz diferença no Linux. */
export function iniciarExecutavel(exe: string, ehConsole = false): Promise<{ semTerminal: boolean }> {
  if (process.platform === "linux") {
    const cmd = comandoIniciarLinux(exe, ehConsole, encontrarTerminal(process.env, noPathDoSistema));
    return new Promise((resolve, reject) => {
      const filho = spawn(cmd.file, cmd.args, {
        cwd: path.dirname(exe),
        detached: true,
        stdio: "ignore",
        env: ambienteSemAppImage(process.env)
      });
      if (cmd.file !== exe) {
        // Abriu num terminal: confere se ele não morreu logo em seguida.
        aguardarTerminal(filho, path.basename(cmd.file)).then(() => resolve({ semTerminal: false }), reject);
        return;
      }
      filho.once("error", reject);
      filho.once("spawn", () => {
        filho.unref();
        resolve({ semTerminal: cmd.semTerminal });
      });
    });
  }
  const cmd = comandoIniciar(exe);
  return new Promise((resolve, reject) => {
    const filho = spawn(cmd.file, cmd.args, {
      cwd: path.dirname(exe),
      // Fora do Windows (desenvolvimento) o executável é chamado direto.
      detached: process.platform !== "win32",
      stdio: "ignore",
      windowsHide: true, // esconde só o cmd intermediário, não a janela do servidor
      windowsVerbatimArguments: cmd.verbatim
    });
    filho.once("error", reject);
    // O cmd termina logo depois de disparar o start: o spawn deu certo.
    filho.once("spawn", () => {
      filho.unref();
      resolve({ semTerminal: false });
    });
  });
}

/**
 * O executável já está rodando? Pergunta ao sistema pelo nome do processo,
 * porque o app não acompanha mais o processo que iniciou (quem fica vivo é o
 * filho do start, ou do terminal no Linux). Isso também pega o servidor aberto
 * por fora do app, que brigaria pela mesma porta.
 *
 * Windows: tasklist. Linux: /proc — só o argv[0] conta, nunca os outros
 * argumentos, senão a janela do terminal (kitty .../SPT.Server.Linux) ou um
 * grep passariam por servidor rodando. Sob Wine/Proton o argv[0] do processo do
 * jogo é o caminho Windows do exe (Z:\...\EscapeFromTarkov.exe), então o mesmo
 * teste serve.
 *
 * Na dúvida (consulta indisponível), responde false: bloquear o botão por
 * falha da consulta seria pior que deixar abrir.
 */
export function estaRodando(exe: string, plataforma: NodeJS.Platform = process.platform, dirProc = "/proc"): Promise<boolean> {
  if (plataforma === "linux") return Promise.resolve(rodandoNoLinux(nomeBase(exe), dirProc));
  if (plataforma !== "win32") return Promise.resolve(false);
  const nome = path.win32.basename(exe);
  return new Promise((resolve) => {
    execFile("tasklist", ["/FI", `IMAGENAME eq ${nome}`, "/NH", "/FO", "CSV"], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(stdout.toLowerCase().includes(`"${nome.toLowerCase()}"`));
    });
  });
}

function nomeBase(caminho: string): string {
  return caminho.split(/[\\/]/).pop() ?? caminho;
}

/** cmdline: conteúdo cru de /proc/<pid>/cmdline (separado por \0). comm: /proc/<pid>/comm. */
export function processoChamado(cmdline: string, comm: string, nome: string): boolean {
  const alvo = nome.toLowerCase();
  if (cmdline) return nomeBase(cmdline.split("\0")[0]).toLowerCase() === alvo;
  // Sem cmdline (processo zumbi, thread do kernel): só sobra o comm, que o kernel corta em 15 caracteres.
  return comm.trim().toLowerCase() === alvo.slice(0, 15);
}

function rodandoNoLinux(nome: string, dirProc: string): boolean {
  let pids: string[];
  try {
    pids = fs.readdirSync(dirProc).filter((e) => /^\d+$/.test(e));
  } catch {
    return false;
  }
  for (const pid of pids) {
    try {
      const cmdline = fs.readFileSync(path.join(dirProc, pid, "cmdline"), "utf8");
      const comm = cmdline ? "" : fs.readFileSync(path.join(dirProc, pid, "comm"), "utf8");
      if (processoChamado(cmdline, comm, nome)) return true;
    } catch {
      // o processo sumiu no meio da leitura, ou é de outro usuário
    }
  }
  return false;
}
