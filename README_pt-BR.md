# SPT Mod Manager

[![Última versão](https://img.shields.io/github/v/release/Nevek20/SPT_Mod_Manager?label=vers%C3%A3o)](https://github.com/Nevek20/SPT_Mod_Manager/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Nevek20/SPT_Mod_Manager/total?label=downloads%20no%20GitHub)](https://github.com/Nevek20/SPT_Mod_Manager/releases)
[![Licença: MIT](https://img.shields.io/badge/licen%C3%A7a-MIT-blue)](LICENSE)

🇺🇸 Read in English: [README.md](README.md)

Um gerenciador de mods no estilo do **Vortex** e do **Mod Organizer 2**, feito especificamente pro **SPT**.

Instale, atualize, ative, desative e remova mods sem ficar mexendo em pasta. Navegue pelo catálogo e instale com um clique, com as dependências vindo junto. Mods que você já instalou na mão continuam funcionando e aparecem na lista como qualquer outro.

> ⚠️ Projeto pessoal, sem vínculo com a equipe do SPT nem com a Battlestate Games. Tarkov e Escape from Tarkov são marcas de seus respectivos donos.

![Tela principal](docs/screenshot.png)

---

## Download

**[Baixe o instalador mais recente em Releases](https://github.com/Nevek20/SPT_Mod_Manager/releases/latest)** (`SPT-Mod-Manager-x.x.x-win-x64.exe`), ou pela [página do mod no sp-mod.com](https://sp-mod.com/mod/2851/spt-mod-manager).

1. Rode o instalador.
2. O SmartScreen do Windows pode avisar que o app não é reconhecido, porque o instalador não tem assinatura digital. Clique em **Mais informações → Executar assim mesmo**.
3. Abra o app e aponte pra pasta do SPT. Ele acha a instância sozinho, inclusive quando o client e o server ficam em pastas diferentes.

O app também verifica se saiu versão nova dele mesmo, então você não precisa voltar aqui pra conferir.

**Linux:** baixe o `SPT-Mod-Manager-x.x.x-linux-x86_64.AppImage` (dê permissão de execução e rode) ou o `.tar.gz` da mesma release. O app funciona com o build nativo de Linux do SPT (`SPT.Server.Linux` / `SPT.Launcher.Linux`; o servidor abre num terminal) e com o SPT rodando todo pelo Proton/Wine (aponte pra pasta dentro do prefixo; os `.exe` são iniciados com `wine`).

**Requisitos:** Windows 10 ou 11 (x64) ou Linux (x64), e um SPT já instalado, até o SPT 5.0. macOS não tem suporte.

---

## Funcionalidades

### Navegar e instalar
- Busque no catálogo de dentro do app, por nome ou categoria, ordenando por downloads, atualizados recentemente, adicionados recentemente ou nome.
- Filtre pelos mods compatíveis com a sua versão do SPT e escolha qual versão do mod instalar.
- Um clique baixa e instala. Download grande vai direto pro disco, com progresso, porcentagem e velocidade na fila de downloads.
- Instale seus próprios `.zip`, `.7z` ou `.rar` pelo seletor de arquivo ou arrastando pra janela.
- Arquivos com estrutura estranha (pasta embrulhando tudo, arquivo solto do lado da `user/`) são tratados. Se o app não reconhece o arquivo, ele mostra o conteúdo e pergunta, em vez de chutar.

![Aba de navegação](docs/screenshot2.png)

### Dependências
- Antes de instalar, o app pergunta pra fonte do que o mod precisa e compara com o que você tem.
- Dependência faltando ou desatualizada aparece na lista com o tamanho, e **Instalar todos** baixa elas primeiro e o mod depois.
- Nos resultados da busca, um selo marca os mods que precisam de algo que você não tem.
- Mod de várias partes (server + client) é tratado como um pacote só: ativar, desativar ou remover uma parte leva as outras junto.

### Atualizações
- **Verificar atualizações** compara cada mod instalado com a fonte e coloca um chip de status em cada linha: atualização disponível, bloqueada ou incompatível com a sua versão do SPT.
- Mod feito pra outra versão do SPT é marcado com o que ele causa de verdade, e aparece num aviso no topo: um mod de servidor assim impede o servidor do SPT de carregar qualquer mod de servidor, e um de client impede o jogo de abrir ("Outdated Mods", desde o SPT 4.1.3) ou é pulado sem aviso (mod de client do SPT 4 no SPT 5, e o contrário).
- **Atualizar todos** instala tudo na ordem das dependências. Quando o mod A precisa da versão nova do mod B, o B vai primeiro.
- Atualizar mantém o que você tinha: mod desativado continua desativado, e se a versão nova mudou o nome da pasta, a antiga é removida em vez de ficar lá carregando duas vezes.
- **Vincular à página do mod** (no menu ⋮ do mod) diz ao app qual mod do catálogo é aquela pasta, pra mods que ele não acha pelo nome. Dá pra informar também a versão instalada, pra mod que não declara versão, e a checagem passa a comparar.

### Addons
- A janela de busca tem uma aba **Addons** ao lado de Mods, no mesmo formato da aba Mods: busca em todos os addons do sp-mod.com (presets, mapas extras, traduções) ou só nos dos seus mods, esconde os que você já tem ou os que não servem, e cada card tem o seletor de versão. Mod que tem addon ganha um selo **+N addon(s)** na linha, que abre essa aba filtrada nele. Addon cujo mod não está instalado oferece abrir a página do mod.
- Cada versão de addon diz com quais versões do mod ela funciona; o app escolhe a que serve pra sua e avisa quando nenhuma serve.
- O addon entra dentro da pasta do mod (na pasta desativada, se o mod estiver desativado) sem mexer no registro do mod. Remover o addon devolve qualquer arquivo do mod que ele tinha substituído.
- Addon que é só um arquivo solto, sem estrutura de pastas, abre a página dele, porque as instruções de lá dizem onde o arquivo vai.

### Organizar
- Ative e desative sem apagar nada.
- Os botões do topo, a busca e os filtros ficam fixos no alto enquanto você rola uma lista longa.
- A lista em árvore junta as partes de um mod numa linha só, com filtros por tipo, status, origem e compatibilidade com Fika, e ordenação por nome, tipo, status, origem ou data de instalação.
- **⟳** (ou F5) relê a pasta do SPT, e mod adicionado ou removido na mão aparece sem reiniciar o app.
- Inicie o servidor e o launcher do SPT direto do cabeçalho.
- Renomeie como um mod aparece sem mexer em nenhum arquivo de verdade.
- Selecione vários mods (Shift+Clique pra um intervalo) e ative, desative ou remova de uma vez.
- Abra a pasta do mod (qualquer uma das metades, em mod de server + client) ou a página dele na fonte.

### Perfis de mods
- Tenha várias montagens na mesma instalação do SPT (solo, Fika com os amigos, testes...), no estilo do MO2. Cada perfil lembra quais mods fazem parte dele e quais ficam ativos, além dos nomes de exibição, das categorias próprias e dos vínculos manuais com a página do mod.
- O perfil ativo salva sozinho: tudo que você faz no app entra nele. Trocar pra outro perfil desativa os mods que não fazem parte dele (nada é apagado) e oferece baixar os que ele tem e não estão instalados.
- A troca é bloqueada com o jogo ou o servidor do SPT abertos, porque os arquivos ficam travados.
- Exporte um perfil pra um arquivo e importe em outro PC, numa instalação nova ou no jogo de um amigo: ele leva a versão e o ID do catálogo de cada mod, então as versões exatas são baixadas. Listas de mods exportadas por versões antigas continuam importando, como perfil novo.

### Transferir entre instalações SPT
- **Importar lista de outra pasta SPT** traz o perfil de mods *ativo* de uma segunda instalação pra esta. Você escolhe a origem no seletor de pasta do sistema; a instância atual é sempre o destino. É a lista daquele perfil, não toda pasta de mod que estiver no disco.
- Mesma linha de SPT (`major.minor`, ex. 3.11.4 → 3.11.5): os pacotes são copiados do disco de origem. Pasta que já existe é pulada, não sobrescrita.
- Linha de SPT diferente (ex. 3.11 → 4.0): os arquivos não são copiados. O catálogo é buscado por um release compatível; senão o mod entra na lista de **Espera** deste perfil.
- A espera não consulta sozinha. **Verificar agora** olha o catálogo; **Vincular à página do mod** define qual página do catálogo é aquela linha; **Escolher outro port** lista outras páginas com o mesmo maintainer e um release pra este SPT (reupload / port de outro autor).
- **Copiar** é separado da lista: **configs** e **saves do SPT** sobrescrevem a partir da outra pasta (só na mesma linha de SPT); **atalhos** mesclam o `Control.ini` pelo nome da ação e funcionam entre linhas. Copiar fica bloqueado com o jogo ou o servidor do SPT abertos. Trocar de perfil fica bloqueado enquanto as instalações da transferência ainda baixam.

### Segurança
- Os arquivos do próprio SPT (como o `spt-core.dll`, ou a pasta `sptushonka` no SPT 5) nunca aparecem nem são mexidos como se fossem mod, e um mod que traga a própria cópia não sobrescreve a sua.
- O conteúdo dos arquivos é conferido antes de extrair, então nada consegue escrever fora da pasta do SPT.
- Toda instalação é verificada arquivo por arquivo antes de dizer que deu certo.
- Verificação de conflito: aponta DLL duplicada entre mods de client e mods de server declarando o mesmo nome.
- Desativar ou remover um mod de que outros precisam (uma biblioteca como o WTT-ContentBackport) pergunta antes e diz quem precisa dele.

### Verificar instalação
- Uma checagem rápida roda toda vez que o app abre e só acende um selo pequeno na barra de resumo quando tem algo errado de verdade.
- **Verificar instalação** faz a checagem completa: mods de servidor numa pasta que o SPT não lê, mod com uma pasta a mais no caminho, mod de client na pasta do servidor (e o contrário), o mesmo mod ativo e desativado ao mesmo tempo, o mesmo ID de mod instalado duas vezes com versões diferentes, client e servidor do SPT em versões diferentes, mods de client feitos pra outra versão do SPT (a mesma conferência que o jogo faz ao abrir), pastas de prepatcher que um mod removido deixou vazias (elas impedem o servidor do SPT de abrir), e restos de instalação interrompida.
- O que o app consegue resolver tem um botão **Corrigir** (ou **Corrigir todos**). Nada muda até você clicar, e nada é apagado: o que sai do lugar vai pra uma pasta de quarentena (`user/spt-mod-manager/quarantine/`) e pode ser restaurado no mesmo painel.

### Idiomas
English, Português, 中文, Русский, Français, 日本語 e Deutsch, escolhido pelo idioma do sistema na primeira vez que abre.

### Aparência
- Temas: Sistema, Escuro, Claro, Areia, Preto (OLED), Oliva e Alto contraste.
- Escolha a sua cor de destaque pros botões e títulos. Se ela ficar difícil de ler no tema, o app escurece ou clareia o tom sozinho.
- Modo daltônico, separado do tema: troca o verde e o vermelho dos status por azul e laranja, que os tipos mais comuns de daltonismo conseguem distinguir.

---

## Achou um bug?

Quando algo dá errado, o erro vem com um botão **Detalhes**. Ele abre uma caixa com:

- **Copiar erro**: o erro junto com a versão do app, do SPT e do Windows, que é exatamente o que precisa pra investigar. O seu nome de usuário do Windows é tirado de qualquer caminho.
- **Abrir issue no GitHub**: abre uma issue nova com tudo isso já preenchido.

Se os downloads falham com erro de rede, **Configurações → Testar conexão** testa cada lugar de onde o app baixa (o sp-mod.com e o GitHub) e mostra o erro de verdade de cada um (DNS, conexão cortada, certificado, tempo esgotado), com o que costuma causar. **Copiar resultado** deixa pronto pra colar num relato.

Você também pode mandar nos comentários da [página no sp-mod.com](https://sp-mod.com/mod/2851/spt-mod-manager).

---

## Como funciona

### Onde os mods ficam
| O quê | Onde |
|---|---|
| Mods de server ativos | `<SPT>/user/mods/` |
| Mods de server desativados | `<SPT>/user/mods.disabled/` |
| Mods de client ativos | `<SPT>/BepInEx/plugins/` |
| Mods de client desativados | `<SPT>/BepInEx/plugins.disabled/` |

### Fontes de mods
O catálogo vem do [sp-mod.com](https://sp-mod.com). O app só lê dele e não precisa de conta nem de chave de API. A Forge Alt era uma segunda opção até a 0.8.x; ela saiu do ar e foi removida, e os mods instalados por ela continuam ligados ao sp-mod.com (as duas usavam os mesmos IDs de mod).

### Como o app reconhece mods instalados
Mods do SPT 4.x e 5.x declaram um ID (`com.autor.mod`), uma versão e as dependências dentro do DLL, e o app lê de lá. É esse ID que liga o mod no disco ao catálogo, e a maioria dos mods se resolve numa única requisição em lote. Quem não tem ID cai na busca por nome, e todo resultado é conferido de novo, porque casar errado é pior que não casar. Depois de achado, o ID do catálogo fica guardado, e as próximas checagens levam segundos.

Pra mods instalados pelo app, vale a versão que a fonte informou na instalação, não a do DLL: tem autor que esquece de subir o número dentro do DLL, e isso faria o aviso de atualização aparecer pra sempre.

### Ordem de carregamento
Mods do SPT 4.x e 5.x cuidam da própria ordem de carregamento, então o app não renomeia pasta nem força ordem nenhuma. Pastas antigas com prefixo numérico (`01_nomedomod`) continuam sendo lidas e ordenadas certo.

### Arquivos que o app guarda na pasta do SPT
Todos ficam em `<pasta do servidor do SPT>/user/spt-mod-manager/` (do SPT 4.1 em diante, `SPT_Runtime/user/spt-mod-manager/`), e a raiz da pasta do SPT fica limpa. Até a 0.7.0 eles ficavam na raiz como `.spt-mod-manager-*.json`; a 0.7.1 move tudo sozinha na primeira vez que abre a instância.
- `registry.json`: quais mods o app instalou e o que a fonte disse sobre eles
- `aliases.json`: os nomes de exibição que você escolheu
- `manifest.json`: arquivos soltos que um mod trouxe fora da própria pasta, pra saírem junto com ele
- `forge-match.json`: IDs do catálogo guardados, pra checagem de atualização ser rápida, e os seus vínculos manuais
- `categories.json`: suas categorias e as categorias do catálogo guardadas
- `profiles.json`: seus perfis de mods
- `pending-transfer.json`: a fila de espera de uma transferência, por perfil de mods
- `addons.json` e `addon-backups/`: addons instalados, os arquivos deles e os arquivos do mod que eles substituíram
- `quarantine/`: o que a **Verificar instalação** tirou do lugar, até você restaurar ou apagar

---

## Limitações conhecidas

- **A detecção de conflito é por arquivo.** Pega DLL duplicado e nome de mod de server repetido, mas não sabe se dois mods mexem na mesma coisa dentro do jogo.
- **Dois mods podem fixar versões diferentes da mesma biblioteca.** Só cabe uma cópia no disco, então vale a última instalada. O diálogo de dependências mostra quais outros mods usam a biblioteca antes de você atualizar.
- **Reinstalar pede o arquivo de novo.** Guardar todo arquivo baixado dobraria o espaço dos seus mods (um mod de 3 GB ocuparia 6 GB).
- **Mods que não estão no catálogo** podem ser instalados e gerenciados, mas não dá pra checar atualização deles.
- **A transferência não copia pacotes entre linhas de SPT.** Um mod 3.11 numa instalação 4.0 vira download do catálogo ou linha de espera, não cópia de arquivo.
- **A espera não é verificada na abertura.** Você aperta **Verificar agora** quando quiser outra olhada.
- **Sem versão pra macOS.** Só Windows e Linux.
- **O Linux é mais novo e menos testado** que o Windows. Se algo der errado lá, o relato de erro já inclui o sistema; manda pra gente.

---

## Desenvolvimento

Precisa do [Node.js](https://nodejs.org/) 18 ou mais novo.

```bash
git clone https://github.com/Nevek20/SPT_Mod_Manager.git
cd SPT_Mod_Manager
npm install
npm run electron:dev     # compila e abre o app
npm test                 # roda os testes
npm run electron:build   # gera o build do sistema atual em release/ (instalador no Windows)
npm run electron:build:linux   # AppImage + tar.gz (precisa de Linux ou macOS; nas releases quem gera é o .github/workflows/linux-build.yml)
```

`npm run dev` abre só a interface no navegador, bom pra mexer em CSS, mas nada que dependa do backend funciona ali.

### Estrutura do projeto
```
electron/
  main.ts          janela, handlers de IPC, configurações
  preload.ts       expõe window.modManagerAPI pra interface
  modManager.ts    tudo que mexe em disco ou na rede
  sources.ts       fontes de mods (sp-mod.com)
  http.ts          requisições de rede (pilha do Chromium, com o fetch do Node de reserva)
  launch.ts        inicia o servidor e o launcher do SPT (start do cmd no Windows, terminal/wine no Linux)
  health.ts        verificação da instalação, correções e quarentena
  addons.ts        instala/remove addons dentro da pasta do mod-pai
  connection.ts    o diagnóstico do "Testar conexão"
  profiles.ts      perfis de mods (trocar, exportar, importar)
  transfer.ts      transfere a lista de mods ativa entre instalações SPT
  modStem.ts       radical do nome e casamento de ports na espera
  peVersion.ts     lê a versão do SPT do SPT.Server.exe
  dotnet.ts        lê o ID, a versão, as dependências e a versão do SPT de dentro do DLL do mod
src/
  App.tsx          a interface
  modTree.ts       agrupa as partes dos mods na lista em árvore
  dependents.ts    quem ainda precisa de um mod que você vai desativar ou remover
  theme.ts         temas, cor de destaque e modo daltônico
  i18n.ts          os 7 dicionários
  reportError.ts   monta o relato de erro
tests/             um arquivo por área (npm test roda todos)
scripts/           scripts de investigação avulsos
```

### Testes
Cada arquivo em `tests/` cobre uma área, e a maioria trabalha em pastas temporárias de verdade. Os DLLs pequenos de `tests/fixtures/` são compilados dos `.cs` ao lado deles (`gera.sh`). O `npm version` roda a suíte inteira antes e se recusa a subir a versão se algo falhar.

---

## Contribuindo

Issues e PRs são bem-vindos. Pra algo grande, abra uma issue antes pra gente alinhar o caminho.

**Traduções são especialmente bem-vindas.** Copie um dicionário existente em `src/i18n.ts`, adicione o código no tipo `Lang` e no `LANG_LABELS`, e rode:

```bash
npx tsx tests/checkTranslations.ts
```

Ele compara cada chave com o inglês e pega o que a revisão manual costuma deixar passar, tipo um marcador como `{name}` renomeado ou esquecido, que faria o app mostrar o `{name}` literal em vez do nome do mod.

---

## Créditos

As traduções pra chinês, russo, francês, japonês e alemão foram feitas pelo **[GΛVRIEL](https://github.com/GAVRIEL-911)**, que montou uma edição multilíngue do Manager por conta própria e ofereceu de volta pro projeto. Português e inglês são mantidos aqui.

Valeu a todo mundo que reporta bug e sugere coisa nos comentários. Boa parte do que está neste README existe porque alguém pediu.

## Licença

[MIT](LICENSE)

A extração de `.rar` usa o [node-unrar-js](https://github.com/YuJianrong/node-unrar.js), um build em WASM do código oficial do UnRAR, que tem licença própria (não é MIT). Veja o `LICENSE.md` do pacote.