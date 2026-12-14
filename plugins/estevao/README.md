# Estevão — liturgia anglicana no Claude

Dá ao Claude dados litúrgicos anglicanos precisos: calendário com regras reais de precedência,
lecionário, coletas e o Ofício Diário completo em várias edições do Livro de Oração Comum /
Book of Common Prayer.

## Como funciona

O plugin liga o Claude ao servidor hospedado do Estevão. Na primeira vez que o Claude usar uma
ferramenta, o navegador abre para você entrar com a mesma conta do portal do Estevão (Google ou
e-mail). Não há nada para copiar ou colar.

## O que dá para perguntar

- "quais as leituras do próximo domingo?"
- "monte as Completas de hoje"
- "compare o Natal no LOC 1662 e no 2019"
- "que festa cai em 29 de junho e qual a cor litúrgica?"

As ferramentas de consulta são somente leitura. A única que grava algo guarda na sua conta o livro
de oração que você segue.

## O que o plugin contém

- **Conector**: o servidor hospedado do Estevão, com 13 ferramentas de consulta (calendário,
  leituras, celebrações, Ofício Diário, comparação entre livros de oração e explicação de cada
  dia), uma ferramenta que guarda o livro de oração escolhido, além de recursos e prompts.
- **Skills**:
  - `anglican-liturgy`: escolher o livro de oração e a ferramenta certa, responder perguntas de
    "por quê" pela trilha de decisão do motor litúrgico e reproduzir o texto litúrgico sem
    paráfrase.
  - `liturgical-planning`: planejar um período (próximos domingos, um tempo litúrgico, um mês ou
    um ano) com celebração, cor e leituras, e exportar em CSV ou para o Google Agenda, Outlook ou
    Apple Calendar. Serve para escala de leitores, paramentos e mural da paróquia.
  - `liturgy-sheet`: montar o folheto do culto pronto para imprimir (Ofício Diário ou leituras de
    um domingo), em Word, PDF ou HTML, com o texto do livro sem alterações.
  - `pray-the-office`: conduzir o Ofício Diário parte por parte, no ritmo de quem reza.

O plugin é só o conector e as skills, que são texto.

## Dados e privacidade

A cada chamada, o Claude envia ao servidor do Estevão só os parâmetros da ferramenta, como uma
data, um código de livro de oração ou um termo de busca. O conteúdo da conversa não é enviado.

Na primeira conexão, você entra com a sua conta do portal do Estevão. O servidor usa essa conta só
para consultar os dados litúrgicos, e você pode desconectar o plugin no portal a qualquer momento.

Na primeira pergunta, o Claude pergunta qual livro de oração você segue e guarda a resposta na sua
conta, para não perguntar de novo. Só o código do livro é guardado. Para trocar ou apagar, é só
pedir ao Claude.

Política de privacidade: https://estevao.caminhoanglicano.com.br/privacy · Suporte:
https://github.com/dodopok/estevao-mcp/issues

---

**English.** Gives Claude accurate Anglican liturgical data from the Estevão engine: the calendar
with real precedence rules, lectionary readings, collects and the fully assembled Daily Office in
more than twenty editions of the Book of Common Prayer and the Livro de Oração Comum. It connects
Claude to the hosted Estevão server (13 read-only tools plus one that saves the user's prayer book
to their account, with browser sign-in and nothing to paste) and includes four skills:
- `anglican-liturgy`;
- `liturgical-planning`, with spreadsheet and calendar export;
- `liturgy-sheet`, print-ready service sheets;
- `pray-the-office`, the Daily Office one part at a time.

The plugin is only the connector and the skills, which are text. Claude sends only tool parameters
such as a date, a prayer book code or a search term; conversation content is not sent. Privacy
policy: https://estevao.caminhoanglicano.com.br/en/privacy.
