# Multi-CLI Bot Hub — Extensão VS Code

![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.90.0-007ACC?style=flat-square&logo=visualstudiocode)
![Node.js](https://img.shields.io/badge/Node.js-20%2B%20LTS-339933?style=flat-square&logo=nodedotjs)
![Windows CMD](https://img.shields.io/badge/Windows-100%25%20CMD%20(Zero%20PowerShell)-1f2937?style=flat-square&logo=windowsterminal)
![TypeScript](https://img.shields.io/badge/TypeScript-5.6-3178C6?style=flat-square&logo=typescript)
![Tests](https://img.shields.io/badge/Testes-52%20Vitest%20%2B%206%20VS%20Code%20Electron-6E9F18?style=flat-square&logo=vitest)
![License](https://img.shields.io/badge/Licen%C3%A7a-MIT-slate?style=flat-square)

**Multi-CLI Bot Hub** é um orquestrador visual de múltiplos bots agênticos acoplado diretamente à **Barra Lateral Direita (Secondary Side Bar)** do Visual Studio Code — deixando o **Explorer à esquerda** e o **Editor de Código no centro** totalmente livres enquanto você conversa com seus agentes na lateral direita.

- **CLIs nativos via PTY real (100% CMD no Windows, zero PowerShell)**: executa `claude`, `codex`, `antigravity`/`agy` e `devin` dentro de terminais `node-pty` + `@xterm/xterm` sem parsing frágil de chat.
- **GitHub Copilot exclusivamente via Extensão do VS Code (`vscode.lm`)**: usa a API oficial de Language Models da extensão `github.copilot-chat` (sem depender de `gh copilot` CLI), com streaming ao vivo dentro do mesmo terminal interativo.
- **Memória Compartilhada `.memoria/` (invisível ao Git)** + **Protocolo de Handoff Lacônico** com **Trava de Turnos** configurável.

---

## Visão Geral Visual

### Dock na Barra Lateral Direita (`Secondary Side Bar`) & Roster Expansível
Rail vertical minimalista (`58px`) com avatares orgânicos animados reagindo ao estado de cada bot, terminal `xterm.js` em altura total e barra inferior arredondada (`Mensagem para @bot...`) que auto-inicia sessões paradas e envia prompts com um Enter.

| Barra Lateral Direita (`460px` — Rail Colapsado) | Roster Expansível (`⊞` — Busca & Agrupamento por Estado) |
| :---: | :---: |
| ![Dock direito 460px com rail vertical de avatares e composer](docs/screenshots/p2_01_sidebar_460_rail.png) | ![Roster expandido com busca e avatares orgânicos animados](docs/screenshots/p2_02_sidebar_460_roster.png) |

### Handoff Lacônico, Trava de Turnos & Gaveta `.memoria/`
Divisor inline de handoff (`⚡ Handoff de @arquiteto → @coder`), banner interativo da **Trava de Turnos** (`Aprovar + Continuar` / `Resetar Trava`) e inspetor/editor ao vivo de `.memoria/` com proteção `.git/info/exclude`.

| Handoff Inline & Banner da Trava de Turnos (`460px`) | Gaveta `.memoria/` Adaptada à Barra Lateral (`460px`) |
| :---: | :---: |
| ![Barra lateral com divisor de handoff e banner da Trava de Turnos](docs/screenshots/p2_03_sidebar_460_handoff_turnlock.png) | ![Gaveta lateral .memoria/ com selo git exclude](docs/screenshots/p2_06_sidebar_460_memory_drawer.png) |

<details>
<summary><strong>Ver mais capturas: Modo Grade Ampla (<code>1280px</code>) e Gerenciador de Bots com Copilot <code>Extensão VS Code</code></strong></summary>

#### Grade Lado a Lado (`split`) em Janela Ampla ou Aba Pop-out
![Grade ampla com Claude, Codex e Copilot Ext lado a lado](docs/screenshots/p2_04_wide_1280_split.png)

#### Gerenciador de Bots & Descoberta de Provedores (CLIs CMD/PTY + Copilot `Extensão VS Code`)
![Modal de Gerenciamento de Bots destacando GitHub Copilot via Extensão VS Code](docs/screenshots/p2_05_bot_manager_copilot_ext.png)

</details>

---

## Como o Projeto Funciona

### Arquitetura

A extensão separa estritamente a camada de processo/VS Code API (**Extension Host**, Node.js/Electron) da interface visual (**Webview**, React + `@xterm/xterm`), trocando mensagens tipadas via [`src/shared/types.ts`](src/shared/types.ts) (`ExtToWebviewMessage` / `WebviewToExtMessage`).

```mermaid
flowchart LR
    subgraph VSCode["VS Code Extension Host (Node.js / Electron)"]
        EXT["extension.ts<br/>Secondary Side Bar, Comandos & Status Bar"]
        VIEW["BotHubViewProvider (Secondary Side Bar)<br/>+ BotHubPanel (Pop-out opcional)"]
        CTRL["BotHubController<br/>Roteador CSP + PtyReplayBuffer (64KB/bot)"]
        DISC["CliDiscoveryService<br/>PATH CMD/POSIX + vscode.lm Probe (RF01)"]
        STORE["BotStore<br/>CRUD Workspace/Global (RF03)"]
        MEM["MemoryService<br/>.memoria/ + FileWatcher (RF04)"]
        PTYM["PtyManager + PtyLoader<br/>node-pty + State Machine (RF02/RF06)"]
        CPLM["CopilotLmSession<br/>Terminal Virtual vscode.lm"]
        HOFF["HandoffEngine<br/>Protocolo Lacônico + Trava (RF05)"]
    end

    subgraph Webview["Webview UI — Barra Lateral Direita (React + xterm.js)"]
        RAIL["BotRail + BotAvatar<br/>Rail 58px / Roster + 5 Blobs Animados"]
        STAGE["BotStageHeader + HandoffBar<br/>Pill Central, Divisor Handoff & Trava"]
        TERM["TerminalCard<br/>xterm.js Nativo + Quick Actions + Composer"]
        MODALS["BotManagerModal & MemoryDrawer"]
    end

    subgraph Runtime["Execução Real & Workspace"]
        CLIS["CLIs Nativos (CMD/PTY)<br/>claude · codex · antigravity/agy · devin"]
        VSLM["Extensão GitHub Copilot Chat<br/>vscode.lm.selectChatModels"]
        DIR[".memoria/<br/>contexto_geral.md · handoffs.log · pendencias.md"]
        GIT[".git/info/exclude<br/>Invisível ao Git"]
    end

    EXT --> VIEW --> CTRL
    CTRL <-->|"postMessage (tipos compartilhados)"| RAIL
    CTRL <--> STAGE
    CTRL <-->|"pty:data / bot:sendPrompt / pty:input / pty:resize"| TERM
    CTRL <--> MODALS

    CTRL --> DISC
    CTRL --> STORE
    CTRL --> MEM
    CTRL --> PTYM
    CTRL --> HOFF

    HOFF --> PTYM
    HOFF --> MEM
    PTYM <-->|"node-pty (cmd.exe / binário nativo)"| CLIS
    PTYM --> CPLM <-->|"Streaming response.text"| VSLM
    MEM <--> DIR
    MEM --> GIT
```

### Principais Mecanismos (RF01–RF06)

#### 1. Dock Nativo na Barra Lateral Direita (`Secondary Side Bar`)
- Registrado em [`package.json`](package.json) diretamente sob `contributes.viewsContainers.secondarySidebar` (`id: "multiCliBotHub"`, view `multiCliBotHub.hubView`), o Hub abre naturalmente no **lado direito do VS Code**, preservando o Explorer na esquerda e o Editor de Código no centro.
- O comando `multiCliBotHub.openHub` foca `multiCliBotHub.hubView.focus` (nunca abre aba central por padrão). Caso queira abrir em aba do editor manualmente, existe o comando opt-in `multiCliBotHub.openInEditor`.
- Um `PtyReplayBuffer` (`64 KB` por bot) em [`src/webview/BotHubController.ts`](src/webview/BotHubController.ts) mantém a saída recente em memória para que arrastar o painel entre barras laterais ou alternar visibilidade nunca perca o conteúdo do terminal.

#### 2. Auto-Discovery de CLIs (100% CMD) & GitHub Copilot via Extensão VS Code (RF01 — `src/services/cliDiscovery.ts`)
O motor de descoberta suporta dois transportes distintos (`transport: 'pty' | 'vscode-lm'`):

| Provedor (`cliProvider`) | Exibição | Transporte | Detecção |
| --- | --- | --- | --- |
| `claude` | Claude Code | `pty` (`CLI Nativo (CMD/PTY)`) | `claude` no `PATH` |
| `codex` | OpenAI Codex CLI | `pty` (`CLI Nativo (CMD/PTY)`) | `codex` no `PATH` |
| `antigravity` | Google Antigravity CLI | `pty` (`CLI Nativo (CMD/PTY)`) | `antigravity` (fallback `agy`) no `PATH` |
| `devin` | Devin CLI | `pty` (`CLI Nativo (CMD/PTY)`) | `devin` no `PATH` |
| `copilot` | GitHub Copilot | `vscode-lm` (`Extensão VS Code`) | Extensão `github.copilot-chat` / `github.copilot` + `vscode.lm.selectChatModels({ vendor: 'copilot' })` (zero busca por CLI no `PATH`) |

- **100% CMD no Windows (Zero PowerShell)**: extensões `.ps1`/`.psc1`/`.psm1`/`.psd1` são filtradas e ignoradas na resolução do `PATH` (aceitando apenas `.exe`, `.cmd`, `.bat`, `.com`), e todas as chamadas de sonda/spawn usam binário direto ou `cmd.exe /d /s /c`.
- Novos bots só podem ser criados para provedores detectados como **Disponível**; alterações nas extensões do VS Code disparam re-detecção automática via `vscode.extensions.onDidChange`.

#### 3. Conversa Sem Atrito: Terminal PTY Nativo + Composer Inferior + Sessão `vscode.lm` (RF02 — `ptyManager.ts` & `copilotLmSession.ts`)
- **CLIs Nativos (`node-pty` + `@xterm/xterm`)**: `stdout`/`stderr` crus com `TERM=xterm-256color`, `COLORTERM=truecolor`, `COMSPEC=cmd.exe` no Windows (`.cmd`/`.bat` via `cmd.exe /d /s /c`; `.ps1` rejeitado explicitamente), `ResizeObserver` protegido contra larguras ocultas (`clientWidth > 16 && clientHeight > 16`) e clique-para-focar.
- **Proteção contra modais de inicialização TUI**: `stripAnsi()` expande sequências CSI de avanço de cursor (`\x1b[nC`) para espaços reais (evitando colapsar textos como `Enter to confirm` em CLIs baseados em Ink, como o Claude Code) e impede que o bootstrap automático colida com prompts interativos iniciais (`waiting_input`).
- **GitHub Copilot via Extensão (`src/services/copilotLmSession.ts`)**: terminal virtual compatível com `PtyProcess` conectado a `vscode.lm.selectChatModels({ vendor: 'copilot' })`, com:
  - Prompt `copilot (ext) > `, edição de linha local, streaming ao vivo de `response.text` e cancelamento via `Ctrl+C` (`vscode.CancellationTokenSource`).
  - Comandos nativos `/model` (lista/troca modelos; honra `--model <família>` em `flags`), `/plan`, `Shift+Tab`, `/clear`, `/bootstrap` e `/help`.
  - Tratamento claro de `vscode.LanguageModelError` (autenticação, consentimento ou cota) impresso diretamente no terminal.
- **Composer Inferior (`bot:sendPrompt`)**: digitar na barra arredondada `Mensagem para @bot...` e pressionar **Enter** inicia automaticamente o bot caso esteja parado e envia a mensagem de forma limpa para o PTY ou para o Copilot LM — mantendo 100% de digitação direta dentro do `xterm.js` (setas, `[y/n]`, `Shift+Tab`, `Ctrl+C`).
- **Quick Actions**: `/plan`, `Shift+Tab` (`\x1b[Z`), `/clear`, `Ctrl+C` (`\x03`) e `Bootstrap` injetados diretamente na sessão ativa.

#### 4. Perfis de Bots, Avatares Orgânicos & Estados Reativos (RF03 & RF06 — `botStore.ts`, `BotAvatar.tsx`, `BotRail.tsx`)
- Handles únicos normalizados com `@` (`@arquiteto`, `@coder`, `@revisor`), 5 avatares orgânicos animados (`grok-orb`, `cyber-visor`, `neon-fox`, `pixel-core`, `astro-bot`), cor de destaque, flags de inicialização, `role` comportamental e escopo `workspace` ou `global`.
- **6 estados em tempo real**: `working` (varredura ativa / streaming), `waiting_input` (alerta âmbar `?` em `[y/n]`, `Approve`, `Allow`, `Enter to confirm`, `? ›`), `idle` (respiração suave e piscar natural), `handoff` (olhar/inclinação direcional + divisor inline), `stopped` e `error` (diagnóstico impresso no terminal e no card com botão **Tentar Novamente**).
- **3 modos de layout (`HubLayoutMode`)**: `focus` (padrão ideal na barra lateral direita), `stack` (empilhado verticalmente) e `split` (lado a lado para painéis largos).

#### 5. Memória Compartilhada `.memoria/` Invisível ao Git (RF04 — `src/services/memoryService.ts`)
- Cria de forma idempotente (flag `wx`, sem sobrescrever arquivos existentes):
  - `.memoria/contexto_geral.md`
  - `.memoria/handoffs.log`
  - `.memoria/pendencias.md`
- Registra `.memoria/` automaticamente em `.git/info/exclude` (suportando repositórios padrão e Git worktrees/submodules via `gitdir:` e `commondir`, com segurança fora de repositórios Git).
- Diretiva de bootstrap injetada automaticamente (quando a sessão está pronta e fora de modais de confirmação) ou sob demanda pelo botão **Bootstrap**:
  > `Leia .memoria/contexto_geral.md antes de agir e atualize .memoria/handoffs.log ao concluir, sem verbosidade.`

#### 6. Protocolo de Handoff Lacônico, Trava de Turnos & Limpeza de Processos (RF05 + Seção 4)
- **Delegação lacônica de 1 linha**:
  ```text
  [Handoff de @arquiteto] Leia .memoria/handoffs.log e execute: implementar validação JWT no middleware. Atualize .memoria/handoffs.log ao concluir, sem verbosidade.
  ```
- **Gatilhos**: manual via botão **`+`** do composer inferior (reseta contador para `0`) ou automático na saída PTY/Copilot LM (`@bot <ação>` ou `HANDOFF @bot: <ação>`, ignorando auto-menções, ecos e duplicatas por 8s).
- **Trava de Turnos (`multiCliBotHub.maxChainedHandoffs`, padrão `2`)**: bloqueia o 3º handoff automático encadeado até o usuário clicar em **Aprovar + Continuar** ou **Resetar Trava**.
- **Zero processos órfãos**: `PtyManager.disposeAll()` encerra toda a árvore de subprocessos (`pty.kill()` + `taskkill /PID <pid> /T /F` no Windows / `SIGKILL` no process group em POSIX) e aguarda todas as limpezas concorrentes (`inFlightCleanups`) na desativação da extensão (`deactivate()`).

---

## Como Configurar e Usar no VS Code

### Pré-requisitos

- **Node.js 20+ (LTS)** e **npm** no `PATH`
- **Visual Studio Code `1.90.0` ou superior** (verificado em VS Code `1.149.0`)
- Pelo menos um provedor pronto:
  - **CLIs nativos no `PATH`**: `claude`, `codex`, `antigravity` / `agy` ou `devin`; **e/ou**
  - **GitHub Copilot**: extensão oficial **`GitHub Copilot Chat`** (`github.copilot-chat`) instalada e autenticada no VS Code.

### 1. Clonar, Instalar e Compilar (100% CMD no Windows)

No Windows, execute pelo **Prompt de Comando (`cmd.exe`)**:

```bat
git clone <URL_DO_REPOSITORIO> control_bot_vs_code
cd control_bot_vs_code
npm.cmd install
npm.cmd run build
```

*(Em macOS / Linux, use `npm install && npm run build`.)*

O build gera:
- `dist/extension.js` — bundle do Extension Host via `esbuild` (externalizando `vscode` e `node-pty`)
- `dist/webview/` — bundle React + `@xterm/xterm` via `Vite`

---

### 2. Como Executar ou Instalar no VS Code

#### Opção A — Modo Desenvolvimento (`F5`) — *Recomendado para testar*
1. Abra a pasta `control_bot_vs_code` no VS Code.
2. Pressione **`F5`** (ou execute **`Run Multi-CLI Bot Hub (Extension Host)`** em [`.vscode/launch.json`](.vscode/launch.json)).
3. A task padrão `build:all` ([`.vscode/tasks.json`](.vscode/tasks.json)) roda explicitamente via **`cmd.exe /d /c`** com `npm.cmd run build` (zero PowerShell!) e abre a janela **[Extension Development Host]**.
4. Nessa janela, abra qualquer workspace de trabalho.

#### Opção B — Empacotar e Instalar Permanentemente (`.vsix`)
1. Gere o pacote `.vsix` no **Prompt de Comando (`cmd.exe`)**:
   ```bat
   npx.cmd @vscode/vsce package
   ```
   Isso gera `multi-cli-bot-hub-0.1.0.vsix` mantendo o pacote enxuto (`docs/**`, `src/**`, `webview/**` e `test/**` são excluídos via [`.vscodeignore`](.vscodeignore), mantendo `dist/` e `resources/bot-hub-icon.svg`).

2. Instale no VS Code pelo CMD:
   ```bat
   code.cmd --install-extension multi-cli-bot-hub-0.1.0.vsix
   ```
   **Ou pela interface gráfica do VS Code:**
   - Abra **Extensions** (`Ctrl+Shift+X`) → clique em **`...`** → **Install from VSIX...** → selecione `multi-cli-bot-hub-0.1.0.vsix`.

#### Opção C — Preview Interativo no Navegador (Sem VS Code)
Para inspecionar a interface rapidamente fora do VS Code (com mock interativo completo de `460px` Dock / Tela Cheia, Roster, Copilot `Extensão VS Code`, Handoff e Trava de Turnos em [`webview/src/vscodeApi.ts`](webview/src/vscodeApi.ts)):

```bat
npm.cmd run dev:webview
```

---

### 3. Primeiro Uso no VS Code (Barra Lateral Direita)

1. **Abra o Hub na Barra Lateral Direita**:
   - Clique no ícone **Multi-CLI Bot Hub** (`resources/bot-hub-icon.svg`) na **Barra Lateral Direita (Secondary Side Bar)**; **ou**
   - Clique no botão **`$(hubot)`** no canto superior direito do editor; **ou**
   - Clique em **`Bot Hub`** no canto inferior direito da **Status Bar**; **ou**
   - Pressione `Ctrl+Shift+P` e execute **`Multi-CLI Bot Hub: Abrir Hub de Bots`**.
   > *Dica:* O painel já nasce acoplado na Barra Lateral Direita para não disputar espaço com o Explorer (esquerda) nem com o Editor (centro). Se desejar, você também pode arrastá-lo para outra barra lateral ou fixar a Secondary Side Bar aberta (`Ctrl+Alt+B`).
2. **Confira os provedores detectados**:
   - Clique no selo **`X/5`** no topo (ou **`+`** no rail esquerdo) para abrir o **Gerenciador de Bots**.
   - CLIs nativos no `PATH` aparecem como **`CLI Nativo (CMD/PTY)`**; o GitHub Copilot aparece como **`Extensão VS Code`** com os modelos detectados.
3. **Crie seus bots**:
   - Clique em **`+`**, escolha um `@handle` (`@arquiteto`, `@coder`, `@revisor`), um avatar orgânico, cor de destaque, provedor disponível, flags opcionais e `role`.
   - Exemplo com Copilot: provedor `copilot`, flags `--model gpt-4o`, role `Revisar diffs e resumir riscos em .memoria/handoffs.log.`
   - Exemplo com Claude: provedor `claude`, flags `--model sonnet`, role `Planejar arquitetura e delegar tarefas curtas.`
4. **Converse imediatamente**:
   - Digite na barra arredondada inferior **`Mensagem para @bot...`** e pressione **Enter** (o bot é iniciado automaticamente se estiver parado!), ou clique diretamente dentro do terminal `xterm.js` para interação TUI nativa.
5. **Orquestre Handoffs e `.memoria/`**:
   - Clique no **`+`** à esquerda do campo de mensagem para abrir o popover de **Handoff Lacônico** (`De` → `Para` → `Ação`).
   - Clique no ícone de pasta **`.memoria/`** na base do rail vertical para abrir/editar `contexto_geral.md`, `handoffs.log` e `pendencias.md`.
   - Para depuração detalhada em tempo real, abra **Output** (`Ctrl+Shift+U`) e selecione o canal **`Multi-CLI Bot Hub`**.

---

## Comandos & Configurações

### Comandos Disponíveis (Command Palette)

| Command ID | Título no VS Code | Função |
| --- | --- | --- |
| `multiCliBotHub.openHub` | `Multi-CLI Bot Hub: Abrir Hub de Bots` | Abre e foca o Hub na **Barra Lateral Direita** (`multiCliBotHub.hubView.focus`, sem abrir aba central) |
| `multiCliBotHub.openInEditor` | `Multi-CLI Bot Hub: Abrir em Aba do Editor` | Opcional (opt-in): abre o Hub em uma aba pop-out do editor |
| `multiCliBotHub.refreshClis` | `Multi-CLI Bot Hub: Re-escanear CLIs e Extensões` | Reexecuta a descoberta de CLIs no `PATH` (CMD) e da extensão GitHub Copilot (`vscode.lm`) |
| `multiCliBotHub.resetHandoffLock` | `Multi-CLI Bot Hub: Resetar Trava de Turnos` | Zera o contador da Trava de Turnos e libera novos handoffs encadeados |

### Configurações (`settings.json`)

| Chave | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `multiCliBotHub.maxChainedHandoffs` | `number` (`1`–`10`) | `2` | Limite máximo de handoffs automáticos encadeados entre bots antes de acionar a Trava de Turnos |
| `multiCliBotHub.autoInitializeMemoria` | `boolean` | `true` | Cria automaticamente `.memoria/` (`contexto_geral.md`, `handoffs.log`, `pendencias.md`) e protege em `.git/info/exclude` |
| `multiCliBotHub.autoDetectHandoffs` | `boolean` | `true` | Detecta automaticamente diretivas `@bot` / `HANDOFF @bot:` na saída PTY/Copilot LM respeitando a Trava de Turnos |
| `multiCliBotHub.bots` | `BotConfig[]` | `[]` | Lista declarativa inicial de bots (importada na primeira carga quando o estado salvo estiver vazio) |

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
      "accentColor": "#f97316",
      "cliProvider": "claude",
      "flags": "--model sonnet",
      "role": "Planejar arquitetura, registrar decisões em .memoria/contexto_geral.md e delegar implementação.",
      "scope": "workspace"
    },
    {
      "id": "bot-revisor",
      "name": "@revisor",
      "avatar": "neon-fox",
      "accentColor": "#10b981",
      "cliProvider": "copilot",
      "flags": "--model gpt-4o",
      "role": "Revisar diffs, apontar regressões e atualizar .memoria/handoffs.log.",
      "scope": "workspace"
    }
  ]
}
```

---

## Scripts do Projeto (`package.json`)

| Script | Comando | Descrição |
| --- | --- | --- |
| `build` | `npm.cmd run build` | Compila Extension Host (`esbuild`) e Webview (`vite`) |
| `build:ext` | `npm.cmd run build:ext` | Gera `dist/extension.js` (externalizando `vscode` e `node-pty`) |
| `build:webview` | `npm.cmd run build:webview` | Compila `webview/` para `dist/webview/` |
| `dev:webview` | `npm.cmd run dev:webview` | Preview interativo standalone do Webview no navegador |
| `preview:webview` | `npm.cmd run preview:webview` | Serve o build de produção `dist/webview/` |
| `watch` | `npm.cmd run watch` | Recompila o Extension Host continuamente em modo watch |
| `typecheck` | `npm.cmd run typecheck` | Checagem estrita de tipos (`tsconfig.json` + `tsconfig.webview.json`) |
| `test` | `npm.cmd test` | Executa as 7 suítes Vitest (`52` testes, incluindo spawn real de `cmd.exe`) |
| `test:watch` | `npm.cmd run test:watch` | Vitest em modo watch |
| `rebuild:electron` | `npm.cmd run rebuild:electron` | Recompila `node-pty` para a ABI do Electron via `@electron/rebuild` |
| `vscode:prepublish` | `npm.cmd run vscode:prepublish` | Hook automático executado antes do empacotamento `.vsix` |

---

## Compatibilidade Electron ABI (`node-pty`)

O Extension Host do VS Code roda sobre o Electron (verificado em VS Code `1.149.0` / Electron `43.8.13` / ABI `148`):

1. **Externalização (`esbuild.config.mjs`)**: `vscode` e `node-pty` ficam marcados como `external`, evitando empacotar binários `.node` em `dist/extension.js`.
2. **Prebuild N-API + Fallback validado (`src/services/ptyLoader.ts`)**:
   - Carrega primeiro o `node-pty` local (que traz prebuild N-API `win32-x64` compatível).
   - Em caso de incompatibilidade ABI (`NODE_MODULE_VERSION` / `ERR_DLOPEN_FAILED`), faz fallback automático priorizando o `node-pty` embutido do próprio VS Code em `vscode.env.appRoot` (`node_modules.asar/node-pty` e `node_modules/node-pty` antes de `node_modules.asar.unpacked/node-pty`).
3. **Rebuild manual opcional**: caso necessário em um ambiente customizado, execute no CMD:
   ```bat
   npm.cmd run rebuild:electron
   ```

---

## Estrutura do Projeto

```text
control_bot_vs_code/
├── .vscode/
│   ├── launch.json                      # Configuração F5 (Extension Development Host)
│   └── tasks.json                       # Tasks 100% CMD (cmd.exe /d /c) para build e watch
├── docs/
│   └── screenshots/                     # Capturas oficiais Phase 2 usadas no README
├── resources/
│   └── bot-hub-icon.svg                 # Ícone monocromático da Barra Lateral Direita
├── src/
│   ├── extension.ts                     # Ativação, Secondary Side Bar, Status Bar, comandos e deactivate()
│   ├── shared/
│   │   └── types.ts                     # Contrato TypeScript compartilhado (Host <-> Webview)
│   ├── webview/
│   │   ├── BotHubController.ts          # HTML/CSP nonce, PtyReplayBuffer (64KB/bot) e roteador único
│   │   ├── BotHubViewProvider.ts        # WebviewViewProvider primário (Secondary Side Bar)
│   │   └── BotHubPanel.ts               # WebviewPanel pop-out opcional (openInEditor)
│   └── services/
│       ├── cliDiscovery.ts              # RF01: Auto-discovery CMD/POSIX + probe vscode.lm para Copilot
│       ├── copilotLmSession.ts          # Sessão virtual interativa via vscode.lm (GitHub Copilot Ext)
│       ├── ptyLoader.ts                 # Loader seguro de node-pty com fallback Electron ABI
│       ├── ptyManager.ts                # RF02/RF06: PTY nativo (CMD), sendPrompt, estados e cleanup
│       ├── botStore.ts                  # RF03: CRUD de bots, handles únicos e gating por provedor
│       ├── memoryService.ts             # RF04: .memoria/, .git/info/exclude e FileWatcher
│       ├── handoffEngine.ts             # RF05: Handoff lacônico, parser PTY e Trava de Turnos
│       └── vscodeBridge.ts              # Bridge desacoplada para testes em Node puro
├── webview/
│   ├── index.html
│   └── src/
│       ├── main.tsx
│       ├── App.tsx                      # Layout duas colunas (rail + canvas), layouts e toasts
│       ├── vscodeApi.ts                 # Bridge acquireVsCodeApi() + Mock standalone (460px / full)
│       ├── styles/theme.css             # Tema matte obsidian dark adaptado à Secondary Side Bar
│       └── components/
│           ├── BotAvatar.tsx            # 5 avatares orgânicos animados (6 estados reativos)
│           ├── BotRail.tsx              # Rail vertical 58px + Roster expansível com busca
│           ├── BotStageHeader.tsx       # Pill central do bot ativo + divisor inline de handoff
│           ├── TerminalCard.tsx         # xterm.js nativo + Quick Actions + composer arredondado
│           ├── HandoffBar.tsx           # Popover de Handoff Lacônico + banner da Trava de Turnos
│           ├── BotManagerModal.tsx      # Descoberta de CLIs / Copilot Extensão VS Code + CRUD
│           └── MemoryDrawer.tsx         # Inspetor/editor vivo de .memoria/
├── test/
│   ├── cliDiscovery.test.ts             # 12 testes (CMD-only, bloqueio .ps1, Copilot vscode.lm, agy)
│   ├── botStore.test.ts                 # 7 testes (CRUD, @handle único, gating por provedor)
│   ├── memoryService.test.ts            # 8 testes (.memoria/, idempotência, .git/info/exclude + worktree)
│   ├── ptyState.test.ts                 # 10 testes (ANSI CSI cursor-forward, estados, CMD-only, cleanup)
│   ├── handoffEngine.test.ts            # 8 testes (formato lacônico, parser PTY, Trava 2/2, override)
│   ├── copilotLm.test.ts                # 6 testes (Copilot vscode.lm streaming, /model, Ctrl+C, erros)
│   ├── ptyRealSpawn.test.ts             # 1 teste real de spawn Windows cmd.exe via node-pty + PID kill
│   └── vscode-integration/
│       └── index.js                     # 6 asserções dentro do Electron real do VS Code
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

### 1. Suíte Unitária & PTY Real (Vitest — 7 suítes, 52 testes)

Execute pelo **Prompt de Comando (`cmd.exe`)**:

```bat
npm.cmd run typecheck
npm.cmd test
```

- `test/cliDiscovery.test.ts` (12) — PATH Windows/POSIX 100% CMD (`.ps1` ignorado), `antigravity`/`agy`, Copilot via `vscode.lm` (zero busca no PATH).
- `test/botStore.test.ts` (7) — CRUD, normalização `@handle`, bloqueio de provedores indisponíveis e preservação de bots salvos.
- `test/memoryService.test.ts` (8) — criação idempotente de `.memoria/` e proteção `.git/info/exclude` (repo padrão, worktree e pasta sem Git).
- `test/ptyState.test.ts` (10) — expansão de `\x1b[nC` no `stripAnsi`, estados reativos, bloqueio de `.ps1`, parsing de flags e `inFlightCleanups`.
- `test/handoffEngine.test.ts` (8) — comando lacônico, parser PTY, supressão de eco/auto-menção/duplicatas e Trava de Turnos `2/2`.
- `test/copilotLm.test.ts` (6) — streaming `vscode.lm`, `/model`, `/plan`, `/clear`, `Ctrl+C`, contexto `.memoria/` e `LanguageModelError`.
- `test/ptyRealSpawn.test.ts` (1) — spawn real de `cmd.exe` via `node-pty`, verificação de echo no `stdout` e encerramento real do PID em `disposeAll()`.

### 2. Teste Real no Host Electron do VS Code (`test/vscode-integration/index.js` — 6/6)

Valida ativação real da extensão, carregamento de `node-pty` local e fallback `node_modules.asar/node-pty` na ABI do Electron, echo real de `cmd.exe` dentro do Electron, abertura do `WebviewViewProvider` na **Barra Lateral Direita** sem abrir aba central, e descoberta real de provedores (`claude`/`agy` CMD + `copilot` `vscode-lm`).

---

## Solução de Problemas (Troubleshooting)

- **Ambiente corporativo bloqueia PowerShell**
  A extensão é **100% CMD** — nenhum serviço, descoberta, spawn de CLI ou task do `.vscode/tasks.json` chama PowerShell. Para comandos manuais de build/test no Windows, abra o **Prompt de Comando (`cmd.exe`)** e utilize `npm.cmd` / `npx.cmd`.
- **GitHub Copilot aparece como *"Não instalado"* no Gerenciador de Bots**
  O Copilot usa exclusivamente a extensão oficial do VS Code (`vscode.lm`), e não o CLI `gh copilot`. Instale a extensão **GitHub Copilot Chat** (`github.copilot-chat`) no Marketplace do VS Code, faça login na sua conta GitHub e clique em **Re-escanear**.
- **Erro ao iniciar um bot ou terminal parece não responder**
  1. Utilize a barra arredondada inferior **`Mensagem para @bot...`** — ela inicia automaticamente sessões paradas antes de enviar o prompt.
  2. Verifique mensagens de diagnóstico em vermelho impressas no próprio terminal e no canal **Output → `Multi-CLI Bot Hub`**.
  3. Se o CLI nativo (ex.: `claude`) exibir um prompt inicial de confirmação de pasta/tema (`Enter to confirm`), clique dentro do terminal e pressione **Enter** para concluir o primeiro acesso; o bootstrap automático aguarda a saída do modal sem sobrescrever sua escolha.
- **Painel exibe *"Build do Webview ausente"***
  Execute `npm.cmd run build` na raiz do projeto pelo CMD e recarregue a janela do VS Code.
- **Erro de módulo nativo `NODE_MODULE_VERSION` / `ERR_DLOPEN_FAILED`**
  O `ptyLoader.ts` alterna automaticamente para o `node-pty` interno do VS Code (`node_modules.asar/node-pty`). Se persistir em ambientes customizados, execute `npm.cmd run rebuild:electron` e reinicie o VS Code.
- **Repositório dentro de pasta sincronizada (ex.: Google Drive `G:\`)**
  O `vite.config.ts` inclui `ensureOutDirPlugin` para evitar corridas de `mkdir` no DriveFS. Caso `npm.cmd install` sofra erros `EPERM`/`ENOENT` ao gravar `node_modules/`, pause a sincronização durante a instalação ou clone em um diretório NTFS local.

---

## Licença

Distribuído sob a licença **MIT**.
