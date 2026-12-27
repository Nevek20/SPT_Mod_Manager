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
import { execFile, spawn } from "child_process";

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

/**
 * Linux (0.9.0): candidatos em ordem; o primeiro programa que existir ganha.
 *
 * - .exe (SPT rodando todo pelo Wine/Proton): vai pelo wine.
 * - Servidor nativo (SPT.Server.Linux) é de console: sem terminal ele roda
 *   invisível, sem log. Tenta os emuladores de terminal mais comuns e, se
 *   nenhum existir, roda direto mesmo (o log fica em user/logs).
 * - Launcher nativo é app de janela: direto.
 */
export function comandosLinux(exe: string, console: boolean): ComandoIniciar[] {
  const c = (file: string, ...args: string[]): ComandoIniciar => ({ file, args, verbatim: false });
  if (/\.exe$/i.test(exe)) return [c("wine", exe)];
  if (!console) return [c(exe)];
  return [
    c("x-terminal-emulator", "-e", exe),
    c("gnome-terminal", "--", exe),
    c("konsole", "-e", exe),
    c("xfce4-terminal", "-x", exe),
    c("kitty", exe),
    c("alacritty", "-e", exe),
    c("xterm", "-e", exe),
    c(exe)
  ];
}

function spawnSolto(cmd: ComandoIniciar, cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const filho = spawn(cmd.file, cmd.args, { cwd, detached: true, stdio: "ignore" });
    filho.once("error", reject);
    filho.once("spawn", () => {
      filho.unref();
      resolve();
    });
  });
}

export async function iniciarExecutavel(exe: string, opcoes: { console?: boolean } = {}): Promise<void> {
  if (process.platform !== "win32") {
    // Extraído de .zip no Linux, o executável às vezes chega sem permissão de execução.
    if (!/\.exe$/i.test(exe)) {
      try {
        fs.accessSync(exe, fs.constants.X_OK);
      } catch {
        try {
          fs.chmodSync(exe, fs.statSync(exe).mode | 0o111);
        } catch {
          // sem permissão pra mudar: o erro de verdade aparece no spawn
        }
      }
    }
    const candidatos = comandosLinux(exe, !!opcoes.console);
    let ultimoErro: unknown;
    for (const cmd of candidatos) {
      try {
        await spawnSolto(cmd, path.dirname(exe));
        return;
      } catch (err) {
        ultimoErro = err;
        // Programa não instalado: tenta o próximo. Outro erro é de verdade.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    if (/\.exe$/i.test(exe)) {
      throw new Error("Wine isn't installed. Start it from your launcher (Steam/Lutris/Bottles), or install the native Linux build of SPT.");
    }
    throw ultimoErro;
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
      resolve();
    });
  });
}

/**
 * O executável já está rodando? Pergunta ao Windows pelo nome do processo,
 * porque o app não acompanha mais o processo que iniciou (quem fica vivo é o
 * filho do start). Isso também pega o servidor aberto por fora do app, que
 * brigaria pela mesma porta.
 *
 * Na dúvida (tasklist indisponível), responde false: bloquear o botão por
 * falha da consulta seria pior que deixar abrir.
 */
export function estaRodando(exe: string): Promise<boolean> {
  if (process.platform !== "win32") return estaRodandoUnix(exe);
  const nome = path.win32.basename(exe);
  return new Promise((resolve) => {
    execFile("tasklist", ["/FI", `IMAGENAME eq ${nome}`, "/NH", "/FO", "CSV"], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(stdout.toLowerCase().includes(`"${nome.toLowerCase()}"`));
    });
  });
}

/**
 * Linux: procura o nome na linha de comando de cada processo. Pega o nativo
 * (SPT.Server.Linux) e também o que roda pelo Wine/Proton, cuja linha de
 * comando traz o caminho do .exe ("Z:\\...\\EscapeFromTarkov.exe").
 */
export function processoNaLista(linhas: string, exe: string): boolean {
  const nome = exe.split(/[\\/]/).pop()!.toLowerCase();
  return linhas
    .toLowerCase()
    .split("\n")
    .some((l) => {
      const t = l.trim();
      return t.startsWith(nome) || t.includes(`/${nome}`) || t.includes(`\\${nome}`);
    });
}

function estaRodandoUnix(exe: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("ps", ["-eo", "args"], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(processoNaLista(stdout, exe));
    });
  });
}
