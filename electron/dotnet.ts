/**
 * Leitor de assembly .NET: só o que o app precisa pra saber que mod é aquele.
 *
 * Até a 0.8.x tudo saía de texto solto no arquivo ("ache um GUID, depois um nome,
 * depois uma versão"), e cada autor que escrevia o metadata de um jeito diferente
 * virava um bug: o GUID da dependência no lugar do GUID do mod, o ajudante do SAIN
 * lido como plugin, o servidor do Fika sem GUID nem versão. Num teste com 40 mods
 * reais do SPT 5.0, um em cada cinco DLLs voltava vazio.
 *
 * Aqui o arquivo é lido pelo formato de verdade (ECMA-335, partição II):
 *   - o plugin de client é o atributo [BepInPlugin], da tabela CustomAttribute;
 *   - o mod de servidor é a classe que tem a propriedade ModGuid, e cada valor
 *     sai do construtor dela, onde o compilador grava "texto -> campo". Assim não
 *     importa a ordem dos campos, nem se o texto aparece em outro lugar do DLL;
 *   - as referências (BepInEx 5, BepInEx 6, servidor do SPT) saem da AssemblyRef.
 *
 * Só lê bytes: nada do DLL é carregado nem executado. O que não for um assembly
 * legível devolve null, e quem chama volta pro leitor por texto do modManager.
 */

// ---------------------------------------------------------------- formato

/** Índice codificado: quantos bits dizem a tabela, e quais são elas. */
const CODIFICADOS = {
  TypeDefOrRef: [2, [0x02, 0x01, 0x1b]],
  HasConstant: [2, [0x04, 0x08, 0x17]],
  HasCustomAttribute: [
    5,
    [0x06, 0x04, 0x01, 0x02, 0x08, 0x09, 0x0a, 0x00, 0x0e, 0x17, 0x14, 0x11, 0x1a, 0x1b, 0x20, 0x23, 0x26, 0x27, 0x28, 0x2a, 0x2c, 0x2b]
  ],
  HasFieldMarshal: [1, [0x04, 0x08]],
  HasDeclSecurity: [2, [0x02, 0x06, 0x20]],
  MemberRefParent: [3, [0x02, 0x01, 0x1a, 0x06, 0x1b]],
  HasSemantics: [1, [0x14, 0x17]],
  MethodDefOrRef: [1, [0x06, 0x0a]],
  MemberForwarded: [1, [0x04, 0x06]],
  CustomAttributeType: [3, [-1, -1, 0x06, 0x0a]],
  ResolutionScope: [2, [0x00, 0x1a, 0x23, 0x01]]
} as const satisfies Record<string, readonly [number, readonly number[]]>;

/**
 * Coluna de tabela: 2 ou 4 bytes fixos, índice pros heaps de texto (S), GUID (G)
 * e blob (B), índice simples pra outra tabela ("t04") ou codificado (acima).
 */
type Coluna = "2" | "4" | "S" | "G" | "B" | `t${string}` | keyof typeof CODIFICADOS;

/** Colunas de cada tabela até AssemblyRef (0x23), a última que interessa. */
const TABELAS: Coluna[][] = [
  /* 00 Module            */ ["2", "S", "G", "G", "G"],
  /* 01 TypeRef           */ ["ResolutionScope", "S", "S"],
  /* 02 TypeDef           */ ["4", "S", "S", "TypeDefOrRef", "t04", "t06"],
  /* 03 FieldPtr          */ ["t04"],
  /* 04 Field             */ ["2", "S", "B"],
  /* 05 MethodPtr         */ ["t06"],
  /* 06 MethodDef         */ ["4", "2", "2", "S", "B", "t08"],
  /* 07 ParamPtr          */ ["t08"],
  /* 08 Param             */ ["2", "2", "S"],
  /* 09 InterfaceImpl     */ ["t02", "TypeDefOrRef"],
  /* 0A MemberRef         */ ["MemberRefParent", "S", "B"],
  /* 0B Constant          */ ["2", "HasConstant", "B"],
  /* 0C CustomAttribute   */ ["HasCustomAttribute", "CustomAttributeType", "B"],
  /* 0D FieldMarshal      */ ["HasFieldMarshal", "B"],
  /* 0E DeclSecurity      */ ["2", "HasDeclSecurity", "B"],
  /* 0F ClassLayout       */ ["2", "4", "t02"],
  /* 10 FieldLayout       */ ["4", "t04"],
  /* 11 StandAloneSig     */ ["B"],
  /* 12 EventMap          */ ["t02", "t14"],
  /* 13 EventPtr          */ ["t14"],
  /* 14 Event             */ ["2", "S", "TypeDefOrRef"],
  /* 15 PropertyMap       */ ["t02", "t17"],
  /* 16 PropertyPtr       */ ["t17"],
  /* 17 Property          */ ["2", "S", "B"],
  /* 18 MethodSemantics   */ ["2", "t06", "HasSemantics"],
  /* 19 MethodImpl        */ ["t02", "MethodDefOrRef", "MethodDefOrRef"],
  /* 1A ModuleRef         */ ["S"],
  /* 1B TypeSpec          */ ["B"],
  /* 1C ImplMap           */ ["2", "MemberForwarded", "S", "t1a"],
  /* 1D FieldRVA          */ ["4", "t04"],
  /* 1E ENCLog            */ ["4", "4"],
  /* 1F ENCMap            */ ["4"],
  /* 20 Assembly          */ ["4", "2", "2", "2", "2", "4", "B", "S", "S"],
  /* 21 AssemblyProcessor */ ["4"],
  /* 22 AssemblyOS        */ ["4", "4", "4"],
  /* 23 AssemblyRef       */ ["2", "2", "2", "2", "4", "B", "S", "S", "B"]
];

const T = { TypeRef: 0x01, TypeDef: 0x02, Field: 0x04, MethodDef: 0x06, MemberRef: 0x0a, CustomAttribute: 0x0c, Assembly: 0x20, AssemblyRef: 0x23 };

/** Bytes de operando das instruções de um byte que têm operando. O resto não tem. */
const OPERANDO = new Map<number, number>();
for (const op of [0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x1f, 0xde]) OPERANDO.set(op, 1);
for (let op = 0x2b; op <= 0x37; op++) OPERANDO.set(op, 1); // desvios curtos
for (let op = 0x38; op <= 0x44; op++) OPERANDO.set(op, 4); // desvios longos
for (const op of [
  0x20, 0x22, 0x27, 0x28, 0x29, 0x6f, 0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x79, 0x7b, 0x7c, 0x7d, 0x7e, 0x7f, 0x80, 0x81, 0x8c, 0x8d,
  0x8f, 0xa3, 0xa4, 0xa5, 0xc2, 0xc6, 0xd0, 0xdd
]) {
  OPERANDO.set(op, 4);
}
for (const op of [0x21, 0x23]) OPERANDO.set(op, 8);
/** As de dois bytes (prefixo FE). */
const OPERANDO_FE = new Map<number, number>([
  [0x06, 4], [0x07, 4], [0x09, 2], [0x0a, 2], [0x0b, 2], [0x0c, 2], [0x0d, 2], [0x0e, 2], [0x12, 1], [0x15, 4], [0x16, 4], [0x19, 1], [0x1c, 4]
]);

const LDSTR = 0x72;
const STFLD = 0x7d;
const CALL = 0x28;
const CALLVIRT = 0x6f;

/** Inteiro comprimido do .NET (1, 2 ou 4 bytes). Devolve o valor e onde ele acaba. */
function comprimido(b: Buffer, pos: number): [number, number] {
  const c = b.readUInt8(pos);
  if ((c & 0x80) === 0) return [c, pos + 1];
  if ((c & 0xc0) === 0x80) return [((c & 0x3f) << 8) | b.readUInt8(pos + 1), pos + 2];
  return [(((c & 0x1f) << 24) | (b.readUInt8(pos + 1) << 16) | b.readUInt16BE(pos + 2)) >>> 0, pos + 4];
}

/** Assembly que este DLL usa, na versão com que foi compilado. */
export interface Referencia {
  nome: string;
  versao: string;
}

class Assembly {
  private readonly secoes: { rva: number; tamanho: number; pos: number }[] = [];
  private readonly heaps = new Map<string, number>();
  private readonly linhas = new Array<number>(64).fill(0);
  private readonly inicio: number[] = [];
  private readonly largura: number[][] = [];
  private readonly heapGrande: number;

  constructor(private readonly b: Buffer) {
    const pe = b.readUInt32LE(0x3c);
    if (b.readUInt32LE(pe) !== 0x4550) throw new Error("não é PE");
    const opcional = pe + 24;
    const diretorios = opcional + (b.readUInt16LE(opcional) === 0x20b ? 112 : 96);
    let s = opcional + b.readUInt16LE(pe + 20);
    for (let i = b.readUInt16LE(pe + 6); i > 0; i--, s += 40) {
      const bruto = b.readUInt32LE(s + 16);
      this.secoes.push({ rva: b.readUInt32LE(s + 12), tamanho: Math.max(b.readUInt32LE(s + 8), bruto), pos: b.readUInt32LE(s + 20) });
    }
    const cli = b.readUInt32LE(diretorios + 14 * 8);
    if (cli === 0) throw new Error("não é .NET");
    const raiz = this.posicao(b.readUInt32LE(this.posicao(cli) + 8));
    if (b.readUInt32LE(raiz) !== 0x424a5342) throw new Error("sem metadata");

    // Lista de heaps: depois do texto da versão do runtime e de 2 bytes de flags.
    let h = raiz + 16 + b.readUInt32LE(raiz + 12) + 2;
    const quantos = b.readUInt16LE(h);
    h += 2;
    for (let i = 0; i < quantos; i++) {
      const fim = b.indexOf(0, h + 8);
      this.heaps.set(b.toString("latin1", h + 8, fim), raiz + b.readUInt32LE(h));
      h += 8 + (((fim - (h + 8)) >> 2) + 1) * 4; // nome alinhado em 4
    }

    const til = this.heap("#~");
    this.heapGrande = b.readUInt8(til + 6);
    const presentes = b.readBigUInt64LE(til + 8);
    let pos = til + 24;
    for (let t = 0; t < 64; t++) {
      if (((presentes >> BigInt(t)) & 1n) === 0n) continue;
      this.linhas[t] = b.readUInt32LE(pos);
      pos += 4;
    }
    for (let t = 0; t < TABELAS.length; t++) {
      this.inicio[t] = pos;
      this.largura[t] = TABELAS[t].map((c) => this.larguraDe(c));
      pos += this.linhas[t] * this.largura[t].reduce((a, x) => a + x, 0);
    }
    if (pos > b.length) throw new Error("tabelas cortadas");
  }

  private larguraDe(c: Coluna): number {
    if (c === "2" || c === "4") return Number(c);
    if (c === "S") return this.heapGrande & 1 ? 4 : 2;
    if (c === "G") return this.heapGrande & 2 ? 4 : 2;
    if (c === "B") return this.heapGrande & 4 ? 4 : 2;
    if (c[0] === "t") return this.linhas[parseInt(c.slice(1), 16)] < 0x10000 ? 2 : 4;
    const [bits, tabelas] = CODIFICADOS[c as keyof typeof CODIFICADOS];
    const maior = Math.max(...tabelas.map((t) => (t < 0 ? 0 : this.linhas[t])));
    return maior < 1 << (16 - bits) ? 2 : 4;
  }

  private heap(nome: string): number {
    const pos = this.heaps.get(nome);
    if (pos === undefined) throw new Error(`sem ${nome}`);
    return pos;
  }

  /** Endereço virtual (RVA) -> posição no arquivo. */
  private posicao(rva: number): number {
    const s = this.secoes.find((x) => rva >= x.rva && rva < x.rva + x.tamanho);
    if (!s) throw new Error("RVA fora das seções");
    return rva - s.rva + s.pos;
  }

  total(tabela: number): number {
    return this.linhas[tabela];
  }

  /** Valor cru de uma célula. As linhas começam em 1, como no formato. */
  celula(tabela: number, linha: number, coluna: number): number {
    if (linha < 1 || linha > this.linhas[tabela]) throw new Error("linha fora da tabela");
    const larguras = this.largura[tabela];
    const soma = (ate: number) => larguras.slice(0, ate).reduce((a, x) => a + x, 0);
    const pos = this.inicio[tabela] + (linha - 1) * soma(larguras.length) + soma(coluna);
    return larguras[coluna] === 2 ? this.b.readUInt16LE(pos) : this.b.readUInt32LE(pos);
  }

  /** Célula com índice codificado -> [tabela, linha]. */
  codificado(tabela: number, linha: number, coluna: number): [number, number] {
    const [bits, tabelas] = CODIFICADOS[TABELAS[tabela][coluna] as keyof typeof CODIFICADOS];
    const v = this.celula(tabela, linha, coluna);
    return [tabelas[v & ((1 << bits) - 1)] ?? -1, v >>> bits];
  }

  texto(tabela: number, linha: number, coluna: number): string {
    const pos = this.heap("#Strings") + this.celula(tabela, linha, coluna);
    return this.b.toString("utf8", pos, this.b.indexOf(0, pos));
  }

  blob(tabela: number, linha: number, coluna: number): Buffer {
    const [tam, pos] = comprimido(this.b, this.heap("#Blob") + this.celula(tabela, linha, coluna));
    return this.b.subarray(pos, pos + tam);
  }

  /** Texto de um ldstr (token 0x70......). O último byte é só uma marca. */
  literal(token: number): string {
    const [tam, pos] = comprimido(this.b, this.heap("#US") + (token & 0xffffff));
    return this.b.toString("utf16le", pos, pos + tam - (tam & 1));
  }

  /** Instruções de um método: [código, operando]. Sem operando (ou com um de outro tamanho) vem 0. */
  *instrucoes(metodo: number): Generator<[number, number]> {
    const rva = this.celula(T.MethodDef, metodo, 0);
    if (rva === 0) return; // abstrato
    let pos = this.posicao(rva);
    const cabecalho = this.b.readUInt8(pos);
    let fim: number;
    if ((cabecalho & 3) === 2) {
      pos += 1;
      fim = pos + (cabecalho >> 2);
    } else {
      fim = pos + 12 + this.b.readUInt32LE(pos + 4);
      pos += 12;
    }
    while (pos < fim) {
      const op = this.b.readUInt8(pos++);
      if (op === 0xfe) {
        pos += 1 + (OPERANDO_FE.get(this.b.readUInt8(pos)) ?? 0);
      } else if (op === 0x45) {
        pos += 4 + 4 * this.b.readUInt32LE(pos); // switch
      } else {
        const n = OPERANDO.get(op) ?? 0;
        yield [op, n === 4 ? this.b.readInt32LE(pos) : n === 1 ? this.b.readInt8(pos) : 0];
        pos += n;
      }
    }
  }

  /** Métodos de um tipo. A linha seguinte da TypeDef diz onde os do próximo começam. */
  metodosDe(tipo: number): { linha: number; nome: string }[] {
    const de = this.celula(T.TypeDef, tipo, 5);
    const ate = tipo < this.linhas[T.TypeDef] ? this.celula(T.TypeDef, tipo + 1, 5) : this.linhas[T.MethodDef] + 1;
    const out: { linha: number; nome: string }[] = [];
    for (let i = de; i < ate; i++) out.push({ linha: i, nome: this.texto(T.MethodDef, i, 3) });
    return out;
  }

  /** Nome do método ou campo apontado por um token de instrução. */
  nomeDoToken(token: number): string {
    const tabela = token >>> 24;
    const linha = token & 0xffffff;
    if (tabela === T.Field) return this.texto(T.Field, linha, 1);
    if (tabela === T.MethodDef) return this.texto(T.MethodDef, linha, 3);
    if (tabela === T.MemberRef) return this.texto(T.MemberRef, linha, 1);
    return "";
  }

  /** Versão em três partes: as colunas começam em `coluna` nas duas tabelas de assembly. */
  private versaoEm(tabela: number, linha: number, coluna: number): string {
    return [0, 1, 2].map((i) => this.celula(tabela, linha, coluna + i)).join(".");
  }

  /** AssemblyVersion do próprio DLL. */
  versao(): string {
    return this.versaoEm(T.Assembly, 1, 1);
  }

  referencias(): Referencia[] {
    const out: Referencia[] = [];
    for (let i = 1; i <= this.linhas[T.AssemblyRef]; i++) {
      out.push({ nome: this.texto(T.AssemblyRef, i, 6), versao: this.versaoEm(T.AssemblyRef, i, 0) });
    }
    return out;
  }

  /** Atributos do BepInEx aplicados no assembly: nome da classe e o blob de argumentos. */
  *atributosBepInEx(): Generator<{ nome: string; dados: Buffer }> {
    // O tipo do atributo se repete muito (todo método async tem um): guarda o nome.
    const nomes = new Map<number, string>();
    for (let i = 1; i <= this.linhas[T.CustomAttribute]; i++) {
      const [tabela, linha] = this.codificado(T.CustomAttribute, i, 1);
      if (tabela !== T.MemberRef) continue; // construtor definido no próprio DLL
      let nome = nomes.get(linha);
      if (nome === undefined) {
        const [dono, tipo] = this.codificado(T.MemberRef, linha, 0);
        nome = dono === T.TypeRef && this.texto(T.TypeRef, tipo, 2) === "BepInEx" ? this.texto(T.TypeRef, tipo, 1) : "";
        nomes.set(linha, nome);
      }
      if (nome) yield { nome, dados: this.blob(T.CustomAttribute, i, 2) };
    }
  }
}

// ---------------------------------------------------------------- o que o app usa

/** Campos do metadata de um mod de servidor. Cada um traz os textos gravados nele. */
export type CamposServidor = Partial<
  Record<"ModGuid" | "Name" | "Author" | "Version" | "SptVersion" | "Incompatibilities" | "ModDependencies", string[]>
>;

export interface DependenciaPlugin {
  guid: string;
  /** Faixa no formato do servidor ("~2.0.0"), ou "*" quando qualquer versão serve. */
  constraint: string;
  opcional: boolean;
}

export interface AssemblyLido {
  /** Versão do próprio arquivo, com 3 partes. */
  versao: string;
  referencias: Referencia[];
  /** Um por classe com [BepInPlugin], na ordem do arquivo. */
  plugins: { guid: string; name: string; version: string }[];
  dependencias: DependenciaPlugin[];
  /** Metadata de mod de servidor, se o DLL declara um. */
  servidor: CamposServidor | null;
}

/** Texto de argumento de atributo (tamanho comprimido + UTF-8). 0xFF é null. */
function textoDeAtributo(d: Buffer, pos: number): [string, number] {
  if (d[pos] === 0xff) return ["", pos + 1];
  const [tam, ini] = comprimido(d, pos);
  if (ini + tam > d.length) throw new Error("atributo cortado");
  return [d.toString("utf8", ini, ini + tam), ini + tam];
}

function lerPlugins(a: Assembly, bepinex6: boolean): Pick<AssemblyLido, "plugins" | "dependencias"> {
  const plugins: AssemblyLido["plugins"] = [];
  const dependencias = new Map<string, DependenciaPlugin>();
  for (const { nome, dados } of a.atributosBepInEx()) {
    // Todo blob começa com 01 00 e termina com a contagem de argumentos nomeados.
    if (nome === "BepInPlugin") {
      const [guid, p1] = textoDeAtributo(dados, 2);
      const [name, p2] = textoDeAtributo(dados, p1);
      const [version] = textoDeAtributo(dados, p2);
      if (guid) plugins.push({ guid, name, version });
    } else if (nome === "BepInDependency") {
      const [guid, p] = textoDeAtributo(dados, 2);
      if (!guid || dependencias.has(guid)) continue;
      // Segundo argumento: as flags (int: 1 = obrigatória, 2 = opcional) ou uma
      // versão em texto. Um texto nunca se lê como 1 ou 2 num inteiro de 4 bytes.
      const flags = p + 4 <= dados.length ? dados.readUInt32LE(p) : 0;
      if (flags === 1 || flags === 2) {
        dependencias.set(guid, { guid, constraint: "*", opcional: flags === 2 });
        continue;
      }
      const [versao] = textoDeAtributo(dados, p);
      // BepInEx 5 (SPT 4): é a versão MÍNIMA. BepInEx 6 (SPT 5): é uma faixa
      // semver, e "1.2.0" sozinho quer dizer exatamente a 1.2.0.
      dependencias.set(guid, { guid, constraint: !versao ? "*" : bepinex6 ? versao : `>=${versao}`, opcional: false });
    }
  }
  return { plugins, dependencias: [...dependencias.values()] };
}

/** "<ModGuid>k__BackingField" -> "ModGuid"; "set_ModGuid" -> "ModGuid". */
const CAMPO_DE_PROPRIEDADE = /^(?:<(\w+)>k__BackingField|set_(\w+))$/;

/**
 * Valores que um método grava em cada propriedade. No construtor, cada uma é
 * "carrega o valor, guarda no campo"; o que foi carregado desde o último
 * "guarda" é o valor desta. Quase tudo é texto, menos a versão, que também aparece
 * como new Version(2, 1, 2) ou como a versão do próprio assembly.
 */
function valoresGravados(a: Assembly, metodo: number, campos: Record<string, string[]>): void {
  let textos: string[] = [];
  let numeros: number[] = [];
  let versaoDoAssembly = false;
  for (const [op, operando] of a.instrucoes(metodo)) {
    if (op === LDSTR) textos.push(a.literal(operando));
    else if (op >= 0x15 && op <= 0x1e) numeros.push(op - 0x16); // ldc.i4.m1 a ldc.i4.8
    else if (op === 0x1f || op === 0x20) numeros.push(operando); // ldc.i4.s e ldc.i4
    if (op !== STFLD && op !== CALL && op !== CALLVIRT) continue;

    const chamado = a.nomeDoToken(operando);
    if (chamado === "get_Version") versaoDoAssembly = true; // GetName().Version.ToString(3)
    const alvo = CAMPO_DE_PROPRIEDADE.exec(chamado);
    if (!alvo) continue;
    const nome = alvo[1] ?? alvo[2];
    if (nome === "Version" && textos.length === 0) {
      if (versaoDoAssembly) textos = [a.versao()];
      else if (numeros.length >= 3) textos = [numeros.slice(0, 3).join(".")];
    }
    if (textos.length > 0 && !campos[nome]) campos[nome] = textos;
    textos = [];
    numeros = [];
    versaoDoAssembly = false;
  }
}

function lerServidor(a: Assembly): CamposServidor | null {
  for (let tipo = 1; tipo <= a.total(T.TypeDef); tipo++) {
    // A classe é do autor e pode ter qualquer nome; estas duas propriedades são
    // do SPT (AbstractModMetadata no 4.0, IModMetadata do 4.1 em diante).
    const metodos = a.metodosDe(tipo);
    if (!["get_ModGuid", "get_SptVersion"].every((nome) => metodos.some((m) => m.nome === nome))) continue;

    const campos: Record<string, string[]> = {};
    for (const m of metodos) if (m.nome === ".ctor") valoresGravados(a, m.linha, campos);
    // Propriedade escrita como ModGuid => "...": o texto está no próprio get.
    for (const m of metodos) {
      if (!m.nome.startsWith("get_") || campos[m.nome.slice(4)]) continue;
      const textos = [...a.instrucoes(m.linha)].filter(([op]) => op === LDSTR).map(([, token]) => a.literal(token));
      if (textos.length > 0) campos[m.nome.slice(4)] = textos;
    }
    if (campos.ModGuid) return campos;
  }
  return null;
}

/** Lê um DLL. null quando não é um assembly .NET que dê pra entender. */
export function lerAssembly(b: Buffer): AssemblyLido | null {
  try {
    const a = new Assembly(b);
    const referencias = a.referencias();
    const bepinex6 = referencias.some((r) => r.nome === "BepInEx.Core");
    return { versao: a.versao(), referencias, ...lerPlugins(a, bepinex6), servidor: lerServidor(a) };
  } catch {
    return null;
  }
}
