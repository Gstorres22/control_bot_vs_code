# Multi-CLI Bot Hub — Extensão VS Code

![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.85.0-007ACC?style=flat-square&logo=visualstudiocode)
![Node.js](https://img.shields.io/badge/Node.js-20%2B%20LTS-339933?style=flat-square&logo=nodedotjs)
![TypeScript](https://img.shields.io/badge/TypeScript-5.6-3178C6?style=flat-square&logo=typescript)
![Vitest](https://img.shields.io/badge/Vitest-47%2F47%20passing-6E9F18?style=flat-square&logo=vitest)
![License](https://img.shields.io/badge/Licen%C3%A7a-MIT-slate?style=flat-square)

**Multi-CLI Bot Hub** é um orquestrador visual estilo **Grok Bot** para múltiplos agentes de linha de comando dentro do Visual Studio Code. Em vez de reescrever ou fazer parsing frágil da saída de cada ferramenta em bolhas de chat, a extensão executa cada CLI real em um terminal **PTY nativo (`node-pty` + `@xterm/xterm`)**, coordena o contexto compartilhado via arquivos em **`.memoria/`** (invisíveis ao Git) e gerencia delegações entre agentes por meio de um **Protocolo de Handoff Lacônico** protegido por **Trava de Turnos**.

---

## Visão Geral Visual

### Palco Grok Bot & Grade Lado a Lado (Split Grid)
Múltiplos agentes CLI rodando simultaneamente em terminais nativos `xterm.js`, com avatares animados reagindo em tempo real ao estado de cada sessão (`working`, `waiting_input`, `idle`) e barra de **Quick Actions** injetadas diretamente no `stdin`.

![Palco Grok Bot em Grade Lado a Lado com terminais xterm.js](docs/screenshots/01_split_grid_stage.png)

### Handoff Direcional Animado entre Bots
Ao disparar um handoff de `@arquiteto` para `@coder`, o avatar de origem vira o olhar na direção do bot destino, um feixe direcional animado conecta os dois agentes no palco e o comando curto de 1 linha é injetado no terminal destino.

![Feixe direcional animado de handoff entre @arquiteto e @coder](docs/screenshots/02_handoff_beam.png)

### Modo Foco & Banner da Trava de Turnos
Alternância instantânea para o **Modo Foco** (um terminal ampliado mantendo as demais sessões montadas em memória) e alerta da **Trava de Turnos** bloqueando o 3º handoff encadeado automático até aprovação explícita (`Aprovar + Continuar`) ou reset (`Resetar Trava`).

![Modo Foco com alerta da Trava de Turnos e controles de aprovação](docs/screenshots/03_focus_mode_turnlock.png)

<details>
<summary><strong>Ver mais capturas: Gerenciador de Bots (Auto-Discovery de CLIs) e Gaveta <code>.memoria/</code></strong></summary>

#### Descoberta Automática de CLIs no PATH & Configurador de Bots (RF01 + RF03)
Exibe quais CLIs estão disponíveis na máquina (`Disponível` com caminho/versão vs. `Não instalado`), impedindo a criação de bots para ferramentas ausentes, junto ao preview ao vivo dos 5 avatares estilo Grok Bot.

![Modal de Gerenciamento de Bots e Descoberta de CLIs](docs/screenshots/04_bot_manager_modal.png)

#### Inspetor & Editor Vivo de `.memoria/` (RF04)
Gaveta deslizante para visualizar e editar `contexto_geral.md`, `handoffs.log` e `pendencias.md` com indicador de proteção em `.git/info/exclude` e botão para abrir diretamente no editor do VS Code.

![Gaveta lateral .memoria/ com proteção Git exclude e editor inline](docs/screenshots/05_memory_drawer.png)

</details>

---

## Como o Projeto Funciona

### Arquitetura

A extensão separa estritamente a camada de sistema operacional/processos (**Extension Host**, Node.js) da interface visual (**Webview**, React + `xterm.js`), comunicando-se exclusivamente por um contrato tipado em [`src/shared/types.ts`](src/shared/types.ts) (`ExtToWebviewMessage` e `WebviewToExtMessage`).

```mermaid
flowchart LR
    subgraph VSCode["VS Code Extension Host (Node.js)"]
        EXT["extension.ts<br/>Comandos, Sidebar & Lifecycle"]
        PANEL["BotHubPanel.ts<br/>WebviewPanel + CSP + Roteador"]
        DISC["CliDiscoveryService<br/>Scan PATH (RF01)"]
        STORE["BotStore<br/>CRUD Workspace/Global (RF03)"]
        MEM["MemoryService<br/>.memoria/ + FileWatcher (RF04)"]
        PTYM["PtyManager + PtyLoader<br/>node-pty + State Machine (RF02/RF06)"]
        HOFF["HandoffEngine<br/>Protocolo Lacônico + Trava (RF05)"]
    end

    subgraph Webview["Webview UI (React + @xterm/xterm)"]
        STAGE["BotStageHeader + BotAvatar<br/>5 Avatares Grok & Feixe Handoff"]
        TERM["TerminalCard<br/>xterm.js Nativo + Quick Actions"]
        HBAR["HandoffBar + Turn Lock"]
        MODALS["BotManagerModal & MemoryDrawer"]
    end

    subgraph OS["Sistema Operacional & Workspace"]
        CLIS["CLIs Nativos<br/>claude · codex · copilot/gh · antigravity/agy · devin"]
        DIR[".memoria/<br/>contexto_geral.md · handoffs.log · pendencias.md"]
        GIT[".git/info/exclude<br/>Invisível ao Git"]
    end

    EXT --> PANEL
    PANEL <-->|"postMessage (tipos compartilhados)"| STAGE
    PANEL <-->|"pty:data / pty:input / pty:resize"| TERM
    PANEL <--> HBAR
    PANEL <--> MODALS

    PANEL --> DISC
    PANEL --> STORE
    PANEL --> MEM
    PANEL --> PTYM
    PANEL --> HOFF

    HOFF --> PTYM
    HOFF --> MEM
    PTYM <-->|"node-pty (stdin/stdout brutos)"| CLIS
    MEM <--> DIR
    MEM --> GIT
```

### Principais Mecanismos (RF01–RF06)

#### 1. Auto-Discovery de CLIs no `PATH` (RF01 — `src/services/cliDiscovery.ts`)
Na ativação da extensão (e sob demanda via **Re-escanear PATH**), o serviço inspeciona o `PATH` do sistema operacional (suportando `.exe`, `.cmd`, `.bat`, `.com` e `.ps1` no Windows, além de binários executáveis em macOS/Linux) com timeout de 2s por sonda para nunca travar a UI:

| Provedor (`cliProvider`) | Exibição | Candidatos verificados no `PATH` | Observações |
| --- | --- | --- | --- |
| `claude` | Claude Code | `claude` | Binário direto |
| `codex` | OpenAI Codex CLI | `codex` | Binário direto |
| `copilot` | GitHub Copilot CLI | `copilot`, `gh copilot` | Detecta `copilot` standalone ou extensão via `gh extension list` / `gh copilot --help` |
| `antigravity` | Google Antigravity CLI | `antigravity`, `agy` | Prefere `antigravity`, faz fallback para `agy` |
| `devin` | Devin CLI | `devin` | Binário direto |

- Somente CLIs detectados como **Disponível** podem ser selecionados ao criar um novo bot.
- Bots salvos anteriormente cujo CLI seja desinstalado depois continuam visíveis na lista (marcados como indisponíveis) para não perder sua configuração.

#### 2. Embed Nativo PTY & Quick Actions (RF02 — `src/services/ptyManager.ts` + `TerminalCard.tsx`)
- **Zero parsing de chat**: o `stdout`/`stderr` bruto do CLI via `node-pty` (`TERM=xterm-256color`, `COLORTERM=truecolor`) vai direto para `@xterm/xterm` com `@xterm/addon-fit` e `@xterm/addon-web-links`. Menus TUI, cores ANSI, seletores interativos e diffs funcionam exatamente como no terminal nativo.
- **Execução segura no Windows**: arquivos `.cmd`/`.bat` são encapsulados automaticamente via `cmd.exe /d /s /c` e scripts `.ps1` via `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`.
- **Quick Actions**: botões no cabeçalho de cada terminal injetam sequências cruas diretamente no `stdin` do PTY:
  - `/plan` (`"/plan\r"`) — alterna/inicia modo de planejamento
  - `Shift+Tab` (`"\x1b[Z"`) — alterna modos nativos (ex.: Auto-Accept / Plan)
  - `/clear` (`"/clear\r"`) — limpa o contexto da sessão CLI
  - `Ctrl+C` (`"\x03"`) — envia `SIGINT` para interromper a ação atual
  - `Bootstrap` — re-injeta a diretiva de papel (`role`) + `.memoria/` na sessão ativa
- **`retainContextWhenHidden: true`**: trocar de aba no VS Code ou alternar entre **Modo Foco** e **Grade Lado a Lado** preserva os terminais e o scrollback vivos.

#### 3. Perfis de Bots & Avatares Estilo Grok Bot (RF03 & RF06 — `src/services/botStore.ts` + `BotAvatar.tsx`)
- Cada bot possui um handle único normalizado (sempre com `@`, ex.: `@arquiteto`, `@coder`, `@revisor`), cor de destaque (`accentColor`), provedor CLI, `flags` de inicialização (com parsing de aspas preservando barras invertidas no Windows), `role` comportamental e escopo (`workspace` ou `global`).
- **5 presets de avatares SVG animados**: `grok-orb`, `cyber-visor`, `neon-fox`, `pixel-core` e `astro-bot`.
- **Classificador de estado em tempo real (`BotStateTracker`)**:
  - `working`: chunks ativos chegando no PTY (janela debounce padrão de 1,5s) — olhos varrendo e barras de telemetria animadas.
  - `waiting_input`: pausa de saída combinada com padrões interativos ANSI-stripped (`[y/n]`, `(Y/n)`, `Approve`, `Allow`, `Press Enter`, `Continue?`, `Confirm`, `? ›`, etc.) — olhos arregalados + alerta âmbar `?`.
  - `idle`: processo vivo e ocioso — respiração suave e piscar natural.
  - `handoff`: pulso direcional (~2,5s) ao delegar para outro bot — cabeça/olhar viram em direção ao bot destino com feixe luminoso conectando os cards no palco.
  - `stopped` / `error`: estado adormecido ou alerta vermelho com diagnóstico.

#### 4. Memória Compartilhada `.memoria/` Invisível ao Git (RF04 — `src/services/memoryService.ts`)
- Ao abrir um workspace (com `multiCliBotHub.autoInitializeMemoria: true`), cria de forma idempotente (usando flag `wx`, **nunca sobrescrevendo arquivos existentes**):
  - `.memoria/contexto_geral.md` — objetivo atual, arquitetura, convenções e decisões
  - `.memoria/handoffs.log` — trilha cronológica compacta das delegações
  - `.memoria/pendencias.md` — checklist de tarefas abertas e bloqueios
- **Proteção invisível ao Git**: adiciona `.memoria/` automaticamente em `.git/info/exclude` (suportando tanto diretórios `.git/` padrão quanto Git worktrees/submodules via `gitdir:` e `commondir`, sem falhar em pastas fora de repositórios Git).
- **Bootstrap automático e sob demanda**: após o banner inicial do CLI estabilizar (~1,8s), injeta a diretiva combinando o `role` do bot com:
  > `Leia .memoria/contexto_geral.md antes de agir e atualize .memoria/handoffs.log ao concluir, sem verbosidade.`
- Um `FileSystemWatcher` monitora `.memoria/**/*` e sincroniza alterações externas ao vivo com a gaveta lateral do Webview.

#### 5. Protocolo de Handoff Lacônico & Trava de Turnos (RF05 — `src/services/handoffEngine.ts`)
- **Zero conversa fiada (economia de tokens)**: toda delegação gera apenas uma linha objetiva injetada no `stdin` do bot destino:
  ```text
  [Handoff de @arquiteto] Leia .memoria/handoffs.log e execute: implementar validação JWT no middleware. Atualize .memoria/handoffs.log ao concluir, sem verbosidade.
  ```
- **Dois gatilhos**:
  1. **Manual (barra inferior `HandoffBar`)**: o usuário escolhe origem (`Usuário` ou `@bot`), destino (`@target`) e ação em 1 linha. Handoffs manuais sempre resetam o contador da trava para `0`.
  2. **Automático via saída PTY (`autoDetectHandoffs`)**: analisa linhas completas (sem códigos ANSI) procurando diretivas explícitas como `@coder implementar rota /health` ou `HANDOFF @revisor: auditar diff`, ignorando auto-menções, ecos de prompt e duplicatas dentro da janela de cooldown (8s).
- **Trava de Turnos (`TurnLockController`)**: limita handoffs automáticos encadeados a `multiCliBotHub.maxChainedHandoffs` (padrão **`2`**, bloqueando automaticamente o **3º**). Quando acionada, o handoff fica retido, o log registra `BLOQUEADO`, e a UI exibe os botões **Aprovar + Continuar** ou **Resetar Trava**.
- Se o bot destino estiver parado (e seu CLI disponível), o motor inicia a sessão PTY automaticamente antes de enviar a diretiva.

#### 6. Encerramento Garantido de Processos (Zero Órfãos)
Fechar o painel `BotHubPanel` ou desativar a extensão (`deactivate()`) aciona `PtyManager.disposeAll()`, que:
1. Chama `pty.kill()` em todas as sessões ativas.
2. No Windows, executa `taskkill /PID <pid> /T /F` para encerrar toda a árvore de subprocessos filhos; em POSIX, envia `SIGKILL` ao process group (`-pid`).
3. Rastreia todas as finalizações em andamento (`inFlightCleanups`) para garantir que `await disposeAll()` só retorne depois que todas as árvores de processos forem encerradas.

---

## Como Configurar e Usar no VS Code

### Pré-requisitos

- **Node.js 20+ (LTS)** e **npm** instalados no `PATH`
- **Visual Studio Code `1.85.0` ou superior**
- Pelo menos um dos CLIs suportados instalado e acessível no `PATH` do sistema (`claude`, `codex`, `copilot` / `gh copilot`, `antigravity` / `agy`, ou `devin`)

### 1. Clonar, Instalar e Compilar

```bash
git clone <URL_DO_REPOSITORIO> control_bot_vs_code
cd control_bot_vs_code
npm install
npm run build
```

> **Dica para Windows PowerShell:** se a política de execução (`ExecutionPolicy`) bloquear `npm.ps1` com `PSSecurityException`, utilize `npm.cmd` e `npx.cmd` nos comandos:
> ```powershell
> npm.cmd install
> npm.cmd run build
> ```

O comando `npm run build` gera:
- `dist/extension.js` — bundle CommonJS do Extension Host via `esbuild` (externalizando `vscode` e `node-pty`)
- `dist/webview/` — bundle React + `xterm.js` via `Vite`

---

### 2. Escolher Como Rodar ou Instalar

#### Opção A — Modo Desenvolvimento no VS Code (`F5`) — *Recomendado para testar e desenvolver*
1. Abra a pasta do projeto (`control_bot_vs_code`) no VS Code.
2. Pressione **`F5`** (ou abra a aba **Run and Debug** e execute **`Run Multi-CLI Bot Hub (Extension Host)`**, já configurado em [`.vscode/launch.json`](.vscode/launch.json)).
3. A task padrão `build:all` ([`.vscode/tasks.json`](.vscode/tasks.json)) compilará a extensão automaticamente e abrirá uma nova janela **[Extension Development Host]**.
4. Nessa nova janela, abra qualquer pasta/projeto de trabalho (workspace) onde deseja orquestrar seus bots.

#### Opção B — Empacotar e Instalar Permanentemente (`.vsix`)
Para instalar a extensão diretamente no seu VS Code do dia a dia (sem precisar abrir via `F5`):

1. Gere o pacote `.vsix` na raiz do repositório:
   ```bash
   npx @vscode/vsce package
   ```
   *(No Windows PowerShell com `npm.ps1` bloqueado, use `npx.cmd @vscode/vsce package`.)*
   Isso criará o arquivo `multi-cli-bot-hub-0.1.0.vsix` (já excluindo `docs/**`, `src/**`, `webview/**` e `test/**` via [`.vscodeignore`](.vscodeignore)).

2. Instale o `.vsix` pelo terminal:
   ```bash
   code --install-extension multi-cli-bot-hub-0.1.0.vsix
   ```
   **Ou pela interface do VS Code:**
   - Abra a aba **Extensions** (`Ctrl+Shift+X`)
   - Clique no menu **`...`** (canto superior direito) → **Install from VSIX...**
   - Selecione `multi-cli-bot-hub-0.1.0.vsix` e recarregue a janela se solicitado.

#### Opção C — Preview Interativo no Navegador (Sem VS Code)
O Webview inclui um **Mock Extension Host** embutido ([`webview/src/vscodeApi.ts`](webview/src/vscodeApi.ts)) que é ativado automaticamente fora do VS Code, simulando descoberta de CLIs, 3 bots ativos com saída ANSI real em `xterm.js`, Quick Actions, botão de simulação de Handoff, Trava de Turnos e gaveta `.memoria/`:

```bash
npm run dev:webview
```

Abra a URL exibida pelo Vite (padrão `http://localhost:5173`).

---

### 3. Primeiro Uso Passo a Passo no VS Code

1. **Abra o Hub**:
   - Clique no ícone **Multi-CLI Bot Hub** (`hubot`) na **Activity Bar** (barra lateral esquerda) e clique em **Abrir Multi-CLI Bot Hub**; **ou**
   - Pressione `Ctrl+Shift+P` (macOS: `Cmd+Shift+P`) e execute **`Multi-CLI Bot Hub: Abrir Hub de Bots`**.
2. **Verifique os CLIs detectados**:
   - Clique no selo **`X/5 CLIs`** no topo (ou `+ Novo Bot`) para abrir o **Gerenciador de Bots** e ver quais ferramentas estão marcadas como **Disponível**.
   - Se instalou um CLI recentemente, clique em **Re-escanear PATH**.
3. **Crie seus bots especializados**:
   - Clique em **`+ Novo Bot`**, escolha um `@handle` único, um avatar Grok, a cor de destaque, um CLI disponível, flags opcionais e uma instrução curta de `role`. Exemplos:
     - **`@arquiteto`** (`claude`) — Flags: `--model sonnet` · Role: `Planejar arquitetura, revisar decisões e delegar tarefas pontuais sem editar código diretamente.`
     - **`@coder`** (`codex`) — Flags: `--full-auto` · Role: `Implementar alterações solicitadas com testes enxutos e registrar resumo em .memoria/handoffs.log.`
     - **`@revisor`** (`copilot`) — Flags: *(vazio)* · Role: `Auditar diffs, apontar regressões de segurança/tipagem e listar pendências.`
4. **Inicie os terminais**:
   - Clique em **Iniciar** no card do bot (ou na barra de controle do card) para abrir o CLI nativo no diretório raiz do workspace.
   - Use **Modo Foco** para trabalhar em um bot em tela cheia ou **Grade Lado a Lado** para acompanhar vários simultaneamente.
5. **Interaja com Quick Actions e Handoffs**:
   - Use `/plan`, `Shift+Tab`, `/clear`, `Ctrl+C` ou `Bootstrap` diretamente no topo do terminal do bot.
   - Use a barra inferior **Handoff** para enviar uma tarefa objetiva de 1 linha a qualquer bot (`De` → `Para` → `Ação` → **Enviar Handoff**).
6. **Inspecione `.memoria/`**:
   - Clique no botão **`.memoria/`** no cabeçalho para revisar/editar `contexto_geral.md`, `handoffs.log` e `pendencias.md` (use `Ctrl+S` para salvar inline ou **Abrir no Editor do VS Code**).

---

## Comandos & Configurações

### Comandos Disponíveis (Command Palette)

| Command ID | Título no VS Code | Função |
| --- | --- | --- |
| `multiCliBotHub.openHub` | `Multi-CLI Bot Hub: Abrir Hub de Bots` | Abre ou foca o painel Webview do Multi-CLI Bot Hub |
| `multiCliBotHub.refreshClis` | `Multi-CLI Bot Hub: Re-escanear CLIs no PATH` | Reexecuta a descoberta de CLIs no `PATH` e atualiza sidebar e Webview |
| `multiCliBotHub.resetHandoffLock` | `Multi-CLI Bot Hub: Resetar Trava de Turnos` | Zera o contador da Trava de Turnos e desbloqueia handoffs encadeados |

### Configurações (`settings.json`)

| Chave | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `multiCliBotHub.maxChainedHandoffs` | `number` (`1`–`10`) | `2` | Limite máximo de handoffs automáticos encadeados entre bots antes de acionar a Trava de Turnos |
| `multiCliBotHub.autoInitializeMemoria` | `boolean` | `true` | Cria automaticamente `.memoria/` (`contexto_geral.md`, `handoffs.log`, `pendencias.md`) e protege em `.git/info/exclude` ao abrir o workspace |
| `multiCliBotHub.autoDetectHandoffs` | `boolean` | `true` | Detecta automaticamente diretivas `@bot` / `HANDOFF @bot:` na saída PTY respeitando a Trava de Turnos |
| `multiCliBotHub.bots` | `BotConfig[]` | `[]` | Lista inicial/declarativa de bots (importada na primeira carga quando o estado persistido está vazio) |

#### Exemplo de `.vscode/settings.json`

```json
{
  "multiCliBotHub.maxChainedHandoffs": 2,
  "multiCliBotHub.autoInitializeMemoria": true,
  "multiCliBotHub.autoDetectHandoffs": true,
  "multiCliBotHub.bots": [
    {
      "id": "bot-arquiteto",
      "name": "@arquiteto",
      "avatar": "grok-orb",
      "accentColor": "#38bdf8",
      "cliProvider": "claude",
      "flags": "--model sonnet",
      "role": "Planejar arquitetura, registrar decisões em .memoria/contexto_geral.md e delegar implementação.",
      "scope": "workspace"
    },
    {
      "id": "bot-coder",
      "name": "@coder",
      "avatar": "cyber-visor",
      "accentColor": "#a855f7",
      "cliProvider": "codex",
      "flags": "",
      "role": "Implementar tarefas objetivas e atualizar .memoria/handoffs.log ao concluir.",
      "scope": "workspace"
    }
  ]
}
```

---

## Scripts do Projeto (`package.json`)

| Script | Comando | Descrição |
| --- | --- | --- |
| `npm run build` | `npm run build:ext && npm run build:webview` | Compila Extension Host (`esbuild`) e Webview (`vite`) |
| `npm run build:ext` | `node esbuild.config.mjs` | Gera `dist/extension.js` (externalizando `vscode` e `node-pty`) |
| `npm run build:webview` | `vite build` | Compila `webview/` para `dist/webview/` |
| `npm run dev:webview` | `vite` | Sobe preview standalone interativo do Webview no navegador |
| `npm run preview:webview` | `vite preview` | Serve o build de produção `dist/webview/` localmente |
| `npm run watch` | `node esbuild.config.mjs --watch` | Recompila o Extension Host em modo watch |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.webview.json` | Checagem estrita de tipos (Extension Host, testes e Webview) |
| `npm test` | `vitest run` | Executa toda a suíte de testes unitários e de integração |
| `npm run test:watch` | `vitest` | Executa Vitest em modo interativo watch |
| `npm run rebuild:electron` | `npx @electron/rebuild -f -w node-pty` | Recompila `node-pty` para a ABI do Electron |
| `npm run vscode:prepublish` | `npm run build` | Hook automático executado pelo `vsce` antes de empacotar |

---

## Compatibilidade Electron ABI (`node-pty`)

O VS Code executa o Extension Host sobre o runtime Electron (cuja ABI nativa pode diferir do Node.js instalado na máquina). Para evitar falhas com módulos nativos:

1. **Externalização no bundler (`esbuild.config.mjs`)**: `vscode` e `node-pty` são declarados como `external`, garantindo que nenhum binário `.node` seja embutido em `dist/extension.js`.
2. **Prebuilds N-API + Fallback automático (`src/services/ptyLoader.ts`)**:
   - Primeiro tenta carregar o `node-pty` local (`node_modules/node-pty`, que já traz prebuilds N-API).
   - Se detectar erro de ABI do Electron (`NODE_MODULE_VERSION` / `ERR_DLOPEN_FAILED`), faz fallback automático para o `node-pty` empacotado dentro do próprio VS Code em `vscode.env.appRoot` (`node_modules.asar.unpacked/node-pty`, `node_modules/node-pty`, `node_modules.asar/node-pty`).
3. **Rebuild manual (se necessário)**: caso ambos falhem em um ambiente customizado, execute:
   ```bash
   npm run rebuild:electron
   ```

---

## Estrutura do Projeto

```text
control_bot_vs_code/
├── .vscode/
│   ├── launch.json               # Configuração F5 (Extension Development Host)
│   └── tasks.json                # Tasks de build e watch
├── docs/
│   └── screenshots/              # Capturas oficiais da UI usadas no README
├── src/
│   ├── extension.ts              # Ativação, Activity Bar TreeView, comandos e deactivate()
│   ├── shared/
│   │   └── types.ts              # Contrato TypeScript compartilhado (Host <-> Webview)
│   ├── webview/
│   │   └── BotHubPanel.ts        # WebviewPanel (retainContextWhenHidden, CSP nonce, roteador)
│   └── services/
│       ├── cliDiscovery.ts       # RF01: Auto-discovery no PATH (Windows + POSIX)
│       ├── ptyLoader.ts          # Loader seguro de node-pty com fallback Electron ABI
│       ├── ptyManager.ts         # RF02/RF06: PTY nativo, bootstrap, estados e cleanup
│       ├── botStore.ts           # RF03: CRUD de bots, handles únicos e gating por CLI
│       ├── memoryService.ts      # RF04: .memoria/, .git/info/exclude e FileWatcher
│       ├── handoffEngine.ts      # RF05: Handoff lacônico, parser PTY e Trava de Turnos
│       └── vscodeBridge.ts       # EventEmitter e bridge desacoplados para testes em Node puro
├── webview/
│   ├── index.html
│   └── src/
│       ├── main.tsx
│       ├── App.tsx               # Estado principal, layouts Foco/Grade e toasts
│       ├── vscodeApi.ts          # Bridge acquireVsCodeApi() + Mock standalone completo
│       ├── styles/theme.css      # Tema dark Grok Bot compatível com variáveis do VS Code
│       └── components/
│           ├── BotAvatar.tsx     # 5 avatares SVG animados sensíveis ao estado e direção
│           ├── BotStageHeader.tsx# Palco superior com feixe SVG de handoff e controles
│           ├── TerminalCard.tsx  # Embed nativo xterm.js + Quick Actions + ResizeObserver
│           ├── HandoffBar.tsx    # Barra de handoff 1 linha + banner da Trava de Turnos
│           ├── BotManagerModal.tsx # Descoberta de CLIs + formulário CRUD de bots
│           └── MemoryDrawer.tsx  # Inspetor/editor vivo de .memoria/
├── test/
│   ├── cliDiscovery.test.ts      # 14 testes (Windows/POSIX PATH, gh copilot, agy, timeouts)
│   ├── botStore.test.ts          # 7 testes (CRUD, normalização @handle, bloqueio de CLI ausente)
│   ├── memoryService.test.ts     # 8 testes (.memoria/, idempotência, .git/info/exclude + worktree)
│   ├── ptyState.test.ts          # 10 testes (ANSI, estados, flags, process-tree + inFlightCleanups)
│   └── handoffEngine.test.ts     # 8 testes (formato lacônico, parser PTY, Trava 2/2, override)
├── esbuild.config.mjs
├── vite.config.ts
├── vitest.config.ts
├── tsconfig.json
├── tsconfig.webview.json
├── package.json
├── .gitignore
└── .vscodeignore
```

---

## Testes Automatizados

A suíte utiliza **Vitest** (`vitest.config.ts`) sobre serviços desacoplados do host Electron (via `vscodeBridge.ts`), cobrindo **5 suítes e 47 testes**:

```bash
npm run typecheck
npm test
```

- `test/cliDiscovery.test.ts` (14 testes) — resolução no `PATH` Windows/POSIX, `copilot` vs `gh copilot`, `antigravity` vs `agy`, timeouts e CLIs ausentes.
- `test/botStore.test.ts` (7 testes) — criação/edição/remoção, normalização única `@handle`, bloqueio para CLIs não instalados e preservação de bots existentes.
- `test/memoryService.test.ts` (8 testes) — criação de `.memoria/`, preservação de conteúdo existente e adição idempotente em `.git/info/exclude` (repositório normal, worktree e pasta não-Git).
- `test/ptyState.test.ts` (10 testes) — remoção de ANSI, transições de estado (`idle` → `working` → `waiting_input` → `handoff` → `stopped`/`error`), parsing de flags e limpeza concorrente de árvore de processos (`inFlightCleanups`).
- `test/handoffEngine.test.ts` (8 testes) — formatação lacônica de 1 linha, detecção via saída PTY com supressão de eco/auto-menção/duplicatas, bloqueio rígido na Trava de Turnos (`2` encadeados bloqueando o 3º) e aprovação/reset manual.

---

## Solução de Problemas (Troubleshooting)

- **PowerShell bloqueia `npm` (`npm.ps1 cannot be loaded` / `PSSecurityException`)**
  Use `npm.cmd` e `npx.cmd` diretamente no PowerShell, ou habilite scripts locais para seu usuário:
  ```powershell
  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
  ```
- **Painel exibe *"Build do Webview ausente"***
  Execute `npm run build` (ou `npm run build:webview`) na raiz do repositório para gerar `dist/webview/` e reabra o painel.
- **CLI instalado na máquina aparece como *"Não instalado"***
  1. Confirme no terminal integrado do VS Code se o comando responde (`where claude` no Windows ou `which claude` no macOS/Linux).
  2. Se você instalou o CLI com o VS Code já aberto, feche e reabra o VS Code para recarregar o `PATH` do sistema e clique em **Re-escanear PATH**.
  3. Para o GitHub Copilot via `gh`, verifique se a extensão está ativa com `gh extension list` (procure `gh-copilot`).
- **Erro de módulo nativo `NODE_MODULE_VERSION` ou `ERR_DLOPEN_FAILED` ao iniciar um bot**
  O `ptyLoader.ts` tenta automaticamente o fallback para o `node-pty` interno do VS Code. Se ainda falhar, execute `npm run rebuild:electron` e reinicie a janela do VS Code.
- **Repositório em pasta sincronizada em nuvem (ex.: Google Drive `G:\`)**
  O `vite.config.ts` já inclui `ensureOutDirPlugin` para evitar corridas de `mkdir` durante o build. Se o `npm install` sofrer erros `EPERM`/`ENOENT` do driver de sincronização ao criar `node_modules/`, pause a sincronização durante a instalação ou mantenha o clone em um diretório NTFS local.

---

## Licença

Distribuído sob a licença **MIT**.
