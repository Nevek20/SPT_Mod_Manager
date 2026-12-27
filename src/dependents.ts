/**
 * Quem ainda precisa do que vai ser desativado/removido.
 *
 * Desativar uma biblioteca (WTT-ContentBackport, UnityToolkit...) e ver o jogo
 * travar ao abrir, sem relação aparente, é o tipo de coisa que a pessoa só
 * descobre depois de meia hora. O DLL de cada mod declara o GUID do que exige
 * (requiresGuids, lido no scan); aqui cruzamos isso com o que vai sair.
 *
 * Só conta dependente ATIVO e que fica: o que já está desativado ou que sai no
 * mesmo lote não carrega, então não quebra. E se outra cópia ativa do mesmo
 * GUID continua instalada, a exigência continua atendida.
 */

export interface ModComDeps {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  guid?: string;
  requiresGuids?: string[];
  packageId?: string;
}

export interface Dependencia {
  /** O mod que sai (nome de exibição). */
  alvo: string;
  /** Mods ativos que exigem ele. */
  dependentes: string[];
}

function chave(m: ModComDeps): string {
  return `${m.type}:${m.id}`;
}

export function dependentesAfetados(saindo: ModComDeps[], todos: ModComDeps[]): Dependencia[] {
  const saem = new Set(saindo.map(chave));
  // Partes do mesmo pacote saem juntas (o backend alterna/remove todas).
  const pacotes = new Set(saindo.map((m) => m.packageId).filter((p): p is string => !!p));
  const sai = (m: ModComDeps) => saem.has(chave(m)) || (!!m.packageId && pacotes.has(m.packageId));

  const ficam = todos.filter((m) => m.enabled && !sai(m));
  const guidsQueFicam = new Set(ficam.map((m) => m.guid?.toLowerCase()).filter((g): g is string => !!g));

  // GUID -> nome de quem sai (inclui as partes irmãs do pacote).
  const saindoPorGuid = new Map<string, string>();
  const nomePorPacote = new Map(saindo.filter((m) => m.packageId).map((m) => [m.packageId!, m.name]));
  for (const m of todos) {
    if (!m.guid || !sai(m)) continue;
    const g = m.guid.toLowerCase();
    if (guidsQueFicam.has(g)) continue; // outra cópia ativa continua atendendo
    const nome = saem.has(chave(m)) ? m.name : nomePorPacote.get(m.packageId!) ?? m.name;
    if (!saindoPorGuid.has(g)) saindoPorGuid.set(g, nome);
  }
  if (saindoPorGuid.size === 0) return [];

  const porAlvo = new Map<string, Set<string>>();
  for (const m of ficam) {
    for (const req of m.requiresGuids ?? []) {
      const alvo = saindoPorGuid.get(req.toLowerCase());
      if (!alvo) continue;
      if (!porAlvo.has(alvo)) porAlvo.set(alvo, new Set());
      porAlvo.get(alvo)!.add(m.name);
    }
  }
  return [...porAlvo].map(([alvo, deps]) => ({ alvo, dependentes: [...deps].sort((a, b) => a.localeCompare(b)) }));
}
