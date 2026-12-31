import type { WindowLayout } from "./windowLayout";

export type ModType = "server" | "client" | "hybrid" | "unknown";

/**
 * Pra que geração do SPT um mod de client foi compilado. Até o SPT 4 o jogo roda
 * em Mono, com BepInEx 5; do 5.0 em diante é IL2CPP, com BepInEx 6. Um plugin de
 * uma geração não carrega na outra, e o BepInEx pula ele sem mostrar erro.
 */
export type ClientLoader = "mono" | "il2cpp";

/** O que um mod de client feito pra outro SPT causa. Ver efeitoNoClient. */
export type ClientSptEffect = "ignored" | "game-exits";

export interface ModInfo {
  id: string; // nome da pasta/arquivo, usado como identificador único
  name: string; // nome de exibição (alias, se definido; senão o nome original)
  originalName: string; // nome derivado da pasta/arquivo, nunca muda
  type: ModType;
  enabled: boolean;
  installedManually: boolean; // true se não está no nosso registro (foi jogado na pasta na mão)
  loadOrder: number; // posição na ordem de carregamento (só relevante pra server mods)
  version?: string; // extraído do package.json do mod, quando existe
  author?: string; // extraído do package.json do mod, quando existe
  installedAt?: string; // data ISO de quando foi instalado pelo app (registro local)
  manifestOnly?: boolean;
  guid?: string; // GUID declarado pelo mod (SPT 4.0) — casamento exato com a Forge // true = mod "órfão" rastreado por manifesto (sem pasta nomeada própria); não suporta habilitar/desabilitar
  /** GUID que o próprio DLL declara (o "guid" pode ter vindo do registro). Sem ele, um client é só biblioteca. */
  dllGuid?: string;
  linkedModName?: string; // nome de exibição de um mod "ligado" (ex: arquivo solto do mesmo install) — remover um remove o outro
  sptVersion?: string;
  sptCompatibility?: "compatible" | "incompatible" | "unknown"; // versão do SPT declarada x instância
  /** Só em mod de client, lido das referências do DLL. */
  clientLoader?: ClientLoader;
  clientSptEffect?: ClientSptEffect;
  packageId?: string; // partes instaladas do mesmo arquivo compartilham esse id
  packageSiblings?: { id: string; type: ModType }[];
  forgeName?: string; // nome publicado na Forge, gravado no registro na instalação — usado como rótulo da linha-pai na árvore
  /**
   * Página deste mod na fonte ativa. Só existe quando o mod foi instalado pelo
   * app E o id gravado é da fonte que está selecionada agora: ids não são
   * intercambiáveis entre fontes, então mostrar o link da outra levaria pra
   * página errada.
   */
  /** Id deste mod na fonte ativa, quando o app o conhece. Abre a página dele. */
  forgeModId?: number;
  /** O mesmo mod (pasta + tipo) existe na pasta ativa E na desativada. Ver scanMods. */
  duplicateOnDisk?: boolean;
  /** O vínculo com a página do catálogo foi escolhido à mão ("Vincular à página do mod"). */
  forgeLinkManual?: boolean;
  /** A versão mostrada foi informada à mão, não lida do mod. */
  versionManual?: boolean;
  /** GUIDs que este mod exige, lidos do DLL. Vazio pra mod sem DLL (package.json). */
  requiresGuids?: string[];
}

export interface InstanceConfig {
  sptPath: string | null;
  serverRoot: string | null; // normalmente igual a sptPath; diferente só em instalações "divididas" (client numa pasta, server numa subpasta)
  sptVersionOverride: string | null;
  sptVersionOverrideFor: string | null; // versão instalada quando a escolha foi feita (ver escolhaAindaVale)
  forgeStatusCache: { name: string; status: "update" | "blocked" | "incompatible" | "info"; version?: string }[] | null;
  forgeCheckedAt: string | null;
  forgeCacheKey: string | null; // de que instância e versão do SPT são os dois campos acima
  modSourceKey: string | null; // fonte de mods escolhida; null = padrão
  downloadCacheGB: number; // limite do cache de downloads, 0 = desligado
  maxDownloads: number; // downloads simultâneos na fila (1 a 3)
  hardwareAcceleration: boolean; // false = desenha sem a placa de vídeo (janela preta, ver main.ts)
  gpuAutoDisabled: boolean; // o app desligou sozinho depois de a placa de vídeo travar; avisa uma vez
  windowLayout: WindowLayout | null; // tamanho normal + fullscreen/maximizado da última sessão
}

export interface RegistryEntry {
  id: string;
  displayName: string;
  type: ModType;
  installedAt: string;
  source: "archive-install" | "manual";
  linkedModId?: string;
  linkedModIds?: string[]; // no registro do órfão: todos os mods que vieram no mesmo arquivo
  // Dados vindos da Forge no momento da instalação — fonte confiável, usada quando
  // o mod não expõe esses campos localmente (ex: client mod, que não tem autor).
  forgeName?: string;
  forgeAuthor?: string;
  forgeVersion?: string;
  forgeGuid?: string;
  forgeId?: number; // id numérico na fonte de onde o mod foi instalado
  forgeSourceKey?: string; // qual fonte gerou o forgeId — ids não são intercambiáveis entre fontes // id de outro registro "ligado" a esse (ex: um mod nomeado + o arquivo solto que veio junto no mesmo install) — removê-lo remove o outro também
  packageId?: string;
}

export interface InstallResult {
  success: boolean;
  message: string;
  mod?: ModInfo;
}

export interface ModListComparison {
  missing: string[]; // presentes na lista importada, mas não encontrados na instância atual
  extra: string[]; // presentes na instância atual, mas não estavam na lista importada
}