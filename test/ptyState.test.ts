import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getVscodeBundledPtyCandidates,
  isElectronAbiError,
  loadNodePty,
  resetPtyLoaderCache,
  type NodePtyModule,
  type PtyExitData,
  type PtyProcess,
} from '../src/services/ptyLoader';
import {
  BotStateTracker,
  PtyManager,
  buildBootstrapPrompt,
  detectWaitingInputPrompt,
  normalizeWindowsDriveLetter,
  parseCliFlags,
  resolveSpawnInvocation,
  stripAnsi,
  terminateProcessTree,
  type BotStoreReadLike,
  type CliDiscoveryReadLike,
} from '../src/services/ptyManager';
import {
  BOOTSTRAP_MEMORY_DIRECTIVE,
  DEFAULT_QUICK_ACTIONS,
  type BotConfig,
  type CliProviderId,
  type CliProviderInfo,
} from '../src/shared/types';

function createFakePtyProcess(pid = 4242): {
  proc: PtyProcess;
  emitData: (chunk: string) => void;
  emitExit: (event: PtyExitData) => void;
  writes: string[];
  resizes: Array<{ cols: number; rows: number }>;
  killMock: ReturnType<typeof vi.fn>;
} {
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: PtyExitData) => void>();
  const writes: string[] = [];
  const resizes: Array<{ cols: number; rows: number }> = [];
  const killMock = vi.fn();

  const proc: PtyProcess = {
    pid,
    cols: 120,
    rows: 32,
    onData: (listener) => {
      dataListeners.add(listener);
      return { dispose: () => dataListeners.delete(listener) };
    },
    onExit: (listener) => {
      exitListeners.add(listener);
      return { dispose: () => exitListeners.delete(listener) };
    },
    write: (data: string) => {
      writes.push(data);
    },
    resize: (cols: number, rows: number) => {
      resizes.push({ cols, rows });
    },
    kill: killMock,
  };

  return {
    proc,
    emitData: (chunk: string) => {
      for (const l of [...dataListeners]) {
        l(chunk);
      }
    },
    emitExit: (event: PtyExitData) => {
      for (const l of [...exitListeners]) {
        l(event);
      }
    },
    writes,
    resizes,
    killMock,
  };
}

afterEach(() => {
  vi.useRealTimers();
  resetPtyLoaderCache();
});

describe('ptyManager — ANSI stripping, flag parsing, waiting_input detector, bootstrap & CMD-only spawn', () => {
  it('strips CSI, OSC, and expands cursor-forward (\\x1b[nC) into spaces for Ink/Claude TUI prompts', () => {
    const raw = '\x1b]0;Claude Code\x07\x1b[1;33mApprove\x1b[0m command? \x1b[32m[y/n]\x1b[0m';
    expect(stripAnsi(raw)).toBe('Approve command? [y/n]');

    // Real Claude Code startup modal emits \x1b[1C between words
    const claudeModal = 'Enter\x1b[1Cto\x1b[1Cconfirm\x1b[2C·\x1b[1CEsc\x1b[1Cto\x1b[1Cexit';
    expect(stripAnsi(claudeModal)).toBe('Enter to confirm  · Esc to exit');
    expect(detectWaitingInputPrompt(claudeModal)).toContain('Enter to confirm');
  });

  it('detects the real full-screen Claude trust dialog drawn with cursor positioning (no \\r\\n between rows)', () => {
    // Byte sequence captured from claude.exe v2.1 inside a VS Code PTY (path made generic)
    const realTrustDialog =
      '\x1b[?9001h\x1b[?1004h\x1b[?25l\x1b[2J\x1b[m\x1b[H\x1b]0;claude\x07\x1b[?25h\x1b[?2004h\x1b[?25l' +
      '\x1b[38;2;255;193;7m\r\n' + '─'.repeat(120) +
      '\x1b[1m\x1b[3;2HAccessing\x1b[1Cworkspace:\x1b[m\x1b[1m\x1b[5;2HC:\\work\\some-repo\x1b[22m' +
      '\x1b[7;2HQuick\x1b[1Csafety\x1b[1Ccheck:\x1b[1CIs\x1b[1Cthis\x1b[1Ca\x1b[1Cproject\x1b[1Cyou\x1b[1Ccreated\x1b[1Cor\x1b[1Cone\x1b[1Cyou\x1b[1Ctrust?' +
      '\x1b[10;2HClaude\x1b[1CCode\'ll\x1b[1Cbe\x1b[1Cable\x1b[1Cto\x1b[1Cread,\x1b[1Cedit,\x1b[1Cand\x1b[1Cexecute\x1b[1Cfiles\x1b[1Chere.' +
      '\x1b[38;2;153;153;153m\x1b]8;id=u-1;https://code.claude.com/docs/en/security\x1b\\\x1b[12;2HSecurity guide\x1b[38;2;177;185;249m\x1b]8;;\x1b\\' +
      '\x1b[14;2H❯\x1b[1CNo,\x1b[1Cexit\x1b[m\x1b[15;4HYes,\x1b[1CI\x1b[1Ctrust\x1b[1Cthis\x1b[1Cfolder' +
      '\x1b[38;2;153;153;153m\x1b[17;2HEnter\x1b[1Cto\x1b[1Cconfirm\x1b[1C·\x1b[1CEsc\x1b[1Cto\x1b[1Ccancel\x1b[>0q\x1b[?u\x1b]7501;?\x07';

    const stripped = stripAnsi(realTrustDialog);
    expect(stripped).toContain('\nEnter to confirm · Esc to cancel');
    expect(stripped).toContain('\n❯ No, exit');
    expect(detectWaitingInputPrompt(realTrustDialog)).toContain('Enter to confirm');
  });

  it('parses CLI flags supporting quotes while preserving Windows backslashes', () => {
    expect(parseCliFlags('')).toEqual([]);
    expect(
      parseCliFlags(
        `--model "claude-sonnet-4" --cwd C:\\Users\\dev\\proj --note 'hello world' --flag="a \\"b\\""`
      )
    ).toEqual([
      '--model',
      'claude-sonnet-4',
      '--cwd',
      'C:\\Users\\dev\\proj',
      '--note',
      'hello world',
      '--flag=a "b"',
    ]);
  });

  it('detects interactive waiting_input prompts ([y/n], Approve, Allow, Press Enter, Do you trust, ? ›) without false positives', () => {
    expect(detectWaitingInputPrompt('\x1b[33mApply patch to src/app.ts? [y/n]\x1b[0m')).toContain(
      '[y/n]'
    );
    expect(detectWaitingInputPrompt('Run shell command `rm -rf dist`? (Y/n)')).toContain('(Y/n)');
    expect(detectWaitingInputPrompt('Approve tool call?')).toBe('Approve tool call?');
    expect(detectWaitingInputPrompt('1. Allow once')).toBe('1. Allow once');
    expect(detectWaitingInputPrompt('Allow')).toBe('Allow');
    expect(detectWaitingInputPrompt('Press Enter to continue')).toBe('Press Enter to continue');
    expect(detectWaitingInputPrompt('Do you trust the files in this folder?')).toContain(
      'Do you trust'
    );
    expect(detectWaitingInputPrompt('? › Confirm edit')).toBe('? › Confirm edit');

    // Non-interactive normal output should NOT trigger waiting_input
    expect(detectWaitingInputPrompt('Compiling TypeScript files...\nDone in 1.2s.')).toBeUndefined();
    expect(
      detectWaitingInputPrompt('The reviewer may approve this pull request tomorrow.')
    ).toBeUndefined();
  });

  it('builds concise bootstrap directive containing bot handle, role, and .memoria/ rule', () => {
    const prompt = buildBootstrapPrompt({
      name: '@arquiteto',
      role: 'Planejar arquitetura  \n  limpa',
    });

    expect(prompt).toContain('[@arquiteto]');
    expect(prompt).toContain('Papel: Planejar arquitetura limpa.');
    expect(prompt).toContain(BOOTSTRAP_MEMORY_DIRECTIVE);
  });

  it('uses 100% CMD on Windows (.cmd/.bat -> cmd.exe /d /s /c, .exe direct) and strictly rejects .ps1', () => {
    const cmdInv = resolveSpawnInvocation(
      { spawnCommand: 'C:\\bin\\claude.cmd', spawnBaseArgs: [] },
      '--model sonnet',
      'win32',
      { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }
    );
    expect(cmdInv).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', 'C:\\bin\\claude.cmd', '--model', 'sonnet'],
    });

    const batInv = resolveSpawnInvocation(
      { spawnCommand: 'C:\\bin\\codex.bat', spawnBaseArgs: [] },
      '--full-auto',
      'win32',
      {}
    );
    expect(batInv).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', 'C:\\bin\\codex.bat', '--full-auto'],
    });

    const exeInv = resolveSpawnInvocation(
      { spawnCommand: 'C:\\bin\\claude.exe', spawnBaseArgs: [] },
      '--model sonnet',
      'win32',
      {}
    );
    expect(exeInv).toEqual({
      command: 'C:\\bin\\claude.exe',
      args: ['--model', 'sonnet'],
    });

    // Zero PowerShell: .ps1 MUST throw CMD-only error and never emit powershell.exe
    expect(() =>
      resolveSpawnInvocation(
        { spawnCommand: 'C:\\bin\\devin.ps1', spawnBaseArgs: [] },
        '--fast',
        'win32',
        {}
      )
    ).toThrow(/100% CMD|bloqueada/i);
  });
});

describe('ptyManager — BotStateTracker state transitions', () => {
  it('transitions stopped -> idle -> working -> waiting_input -> working -> idle -> handoff -> stopped/error', () => {
    vi.useFakeTimers();
    const observed: string[] = [];
    const tracker = new BotStateTracker({
      workingDebounceMs: 1000,
      defaultHandoffDurationMs: 2000,
      onChange: (view) => observed.push(view.state),
    });

    expect(tracker.getView().state).toBe('stopped');

    tracker.markStarted();
    expect(tracker.getView().state).toBe('idle');

    tracker.onOutputChunk('Reading codebase...\n');
    expect(tracker.getView().state).toBe('working');

    vi.advanceTimersByTime(1000);
    expect(tracker.getView().state).toBe('idle');

    tracker.onOutputChunk('\x1b[33mAllow editing package.json? [y/n]\x1b[0m');
    expect(tracker.getView().state).toBe('working');
    vi.advanceTimersByTime(1000);
    expect(tracker.getView().state).toBe('waiting_input');
    expect(tracker.getView().waitingReason).toContain('[y/n]');

    tracker.onUserInput('y');
    expect(tracker.getView().state).toBe('working');
    expect(tracker.getView().waitingReason).toBeUndefined();
    vi.advanceTimersByTime(1000);
    expect(tracker.getView().state).toBe('idle');

    tracker.triggerHandoff('bot-coder', '@coder', 2000);
    expect(tracker.getView().state).toBe('handoff');
    expect(tracker.getView().handoffTargetId).toBe('bot-coder');
    expect(tracker.getView().handoffTargetName).toBe('@coder');

    vi.advanceTimersByTime(2000);
    expect(tracker.getView().state).toBe('idle');
    expect(tracker.getView().handoffTargetId).toBeUndefined();

    tracker.markExited(1, false);
    expect(tracker.getView().state).toBe('error');
    expect(tracker.getView().errorMessage).toContain('1');

    tracker.markStarted();
    tracker.markExited(0, false);
    expect(tracker.getView().state).toBe('stopped');

    expect(observed).toContain('waiting_input');
    expect(observed).toContain('handoff');
    expect(observed).toContain('error');
    tracker.dispose();
  });
});

describe('ptyManager — terminateProcessTree, sendPrompt, bootstrap guard & Electron ABI loader', () => {
  it('calls pty.kill() plus Windows taskkill / POSIX process-group kill', async () => {
    const fakeWin = createFakePtyProcess(9001);
    const execTaskkill = vi.fn(async () => undefined);
    await terminateProcessTree(fakeWin.proc, {
      platform: 'win32',
      execTaskkill,
    });
    expect(fakeWin.killMock).toHaveBeenCalledTimes(1);
    expect(execTaskkill).toHaveBeenCalledWith(9001);

    const fakePosix = createFakePtyProcess(9002);
    const killProcessGroup = vi.fn();
    await terminateProcessTree(fakePosix.proc, {
      platform: 'linux',
      killProcessGroup,
    });
    expect(fakePosix.killMock).toHaveBeenCalledTimes(1);
    expect(killProcessGroup).toHaveBeenCalledWith(9002);
  });

  it('spawns PTY with xterm-256color, skips auto-bootstrap on startup modal, and auto-starts on sendPrompt()', async () => {
    vi.useFakeTimers();

    const bot: BotConfig = {
      id: 'bot-1',
      name: '@arquiteto',
      avatar: 'grok-orb',
      accentColor: '#38bdf8',
      cliProvider: 'claude',
      flags: '--model sonnet',
      role: 'Definir arquitetura',
      scope: 'workspace',
    };

    const provider: CliProviderInfo = {
      id: 'claude',
      displayName: 'Claude Code',
      description: 'Claude',
      transport: 'pty',
      binaryCandidates: ['claude'],
      available: true,
      resolvedPath: 'C:\\bin\\claude.exe',
      spawnCommand: 'C:\\bin\\claude.exe',
      spawnBaseArgs: [],
      defaultQuickActions: [...DEFAULT_QUICK_ACTIONS],
    };

    const fakePty = createFakePtyProcess(5555);
    const spawnMock = vi.fn<NodePtyModule['spawn']>(() => fakePty.proc);
    const terminateTree = vi.fn(async () => undefined);

    const botStore: BotStoreReadLike = {
      listBots: () => [bot],
      getBot: (id) => (id === bot.id ? bot : undefined),
    };
    const cliDiscovery: CliDiscoveryReadLike = {
      getProvider: (id: CliProviderId) => (id === 'claude' ? provider : undefined),
      isProviderAvailable: (id: CliProviderId) => id === 'claude',
    };

    const manager = new PtyManager({
      botStore,
      cliDiscovery,
      getWorkspaceRoot: () => process.cwd(),
      ptyLoader: () => ({
        ok: true,
        module: { spawn: spawnMock },
        source: 'local',
        resolvedPath: 'node-pty',
        attempts: [],
      }),
      workingDebounceMs: 1000,
      bootstrapDelayMs: 500,
      platform: 'win32',
      terminateTree,
    });

    // sendPrompt auto-starts a stopped bot but must NOT type into a CLI that is still booting:
    // the prompt is queued until the CLI output settles.
    const sendRes = await manager.sendPrompt(bot.id, 'Listar arquivos do projeto');
    expect(sendRes.ok).toBe(true);
    expect(sendRes.queued).toBe(true);
    expect(spawnMock).toHaveBeenCalledWith(
      'C:\\bin\\claude.exe',
      ['--model', 'sonnet'],
      expect.objectContaining({
        name: 'xterm-256color',
        env: expect.objectContaining({
          TERM: 'xterm-256color',
          ComSpec: expect.stringMatching(/cmd\.exe$/i),
        }),
      })
    );
    expect(fakePty.writes).toEqual([]);

    // Simulate startup trust modal (with \x1b[1C spacing) — neither the queued prompt nor the
    // auto-bootstrap may be typed into it (its default answer is "No, exit").
    fakePty.emitData('Do\x1b[1Cyou\x1b[1Ctrust\x1b[1Cthis\x1b[1Cfolder?\r\nEnter\x1b[1Cto\x1b[1Cconfirm\r\n');
    await vi.advanceTimersByTimeAsync(5000);
    expect(fakePty.writes).toEqual([]);
    expect(manager.getSession(bot.id)?.state).toBe('waiting_input');

    // A second prompt while the modal is up reports what is blocking delivery
    const blockedRes = await manager.sendPrompt(bot.id, 'Segunda mensagem');
    expect(blockedRes).toMatchObject({ ok: true, queued: true });
    expect(blockedRes.blockedBy).toMatch(/Enter to confirm/i);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fakePty.writes).toEqual([]);

    // xterm's automatic reply to a terminal query must not count as answering the modal
    manager.write(bot.id, '\x1b[?1;2c');
    await vi.advanceTimersByTimeAsync(5000);
    expect(fakePty.writes).toEqual(['\x1b[?1;2c']);

    // User answers the modal in the terminal (Enter); the CLI then shows its normal input prompt
    manager.write(bot.id, '\r');
    fakePty.writes.length = 0;
    fakePty.emitData('\x1b[2J\x1b[HWelcome to Claude Code\r\n\r\n> \r\n');
    await vi.advanceTimersByTimeAsync(5000);
    // Bootstrap (role + .memoria directive) goes first through the same queue, then the prompts
    expect(fakePty.writes).toEqual([
      buildBootstrapPrompt(bot),
      '\r',
      'Listar arquivos do projeto',
      '\r',
      'Segunda mensagem',
      '\r',
    ]);

    // Quick Action write & resize pass directly to PTY
    fakePty.writes.length = 0;
    expect(manager.write(bot.id, '\x1b[Z')).toBe(true);
    expect(fakePty.writes[0]).toBe('\x1b[Z');
    manager.resize(bot.id, 140, 40);
    expect(fakePty.resizes).toEqual([{ cols: 140, rows: 40 }]);

    // dispose() invokes process-tree cleanup
    manager.dispose();
    expect(terminateTree).toHaveBeenCalledTimes(1);
    expect(terminateTree).toHaveBeenCalledWith(fakePty.proc, 'win32');
    expect(manager.isRunning(bot.id)).toBe(false);
  });

  it('normalizes the Windows drive letter VS Code reports in lowercase (Claude trust is case-sensitive)', () => {
    expect(normalizeWindowsDriveLetter('g:\\Meu Drive\\repo', 'win32')).toBe('G:\\Meu Drive\\repo');
    expect(normalizeWindowsDriveLetter('G:\\Meu Drive\\repo', 'win32')).toBe('G:\\Meu Drive\\repo');
    expect(normalizeWindowsDriveLetter('\\\\server\\share\\repo', 'win32')).toBe('\\\\server\\share\\repo');
    expect(normalizeWindowsDriveLetter('g:/not-windows', 'linux')).toBe('g:/not-windows');
  });

  it('spawns in the uppercase-drive cwd and delivers prompts to a ready CLI as text, pause, Enter', async () => {
    vi.useFakeTimers();
    const bot: BotConfig = {
      id: 'bot-ready',
      name: '@coder',
      avatar: 'cyber-visor',
      accentColor: '#a855f7',
      cliProvider: 'claude',
      flags: '',
      role: '',
      scope: 'workspace',
    };
    const provider: CliProviderInfo = {
      id: 'claude',
      displayName: 'Claude Code',
      description: 'Claude',
      transport: 'pty',
      binaryCandidates: ['claude'],
      available: true,
      resolvedPath: 'C:\\bin\\claude.exe',
      spawnCommand: 'C:\\bin\\claude.exe',
      spawnBaseArgs: [],
      defaultQuickActions: [...DEFAULT_QUICK_ACTIONS],
    };
    const fakePty = createFakePtyProcess(4242);
    const spawnMock = vi.fn<NodePtyModule['spawn']>(() => fakePty.proc);
    const lowercaseRoot = process.cwd().replace(/^([A-Z]):/, (_m, d: string) => `${d.toLowerCase()}:`);
    const manager = new PtyManager({
      botStore: { listBots: () => [bot], getBot: (id) => (id === bot.id ? bot : undefined) },
      cliDiscovery: {
        getProvider: (id: CliProviderId) => (id === 'claude' ? provider : undefined),
        isProviderAvailable: (id: CliProviderId) => id === 'claude',
      },
      getWorkspaceRoot: () => lowercaseRoot,
      ptyLoader: () => ({ ok: true, module: { spawn: spawnMock }, source: 'local', resolvedPath: 'node-pty', attempts: [] }),
      bootstrapDelayMs: -1,
      platform: 'win32',
      terminateTree: vi.fn(async () => undefined),
    });

    await manager.startBot(bot.id);
    expect(spawnMock.mock.calls[0][2].cwd).toBe(normalizeWindowsDriveLetter(lowercaseRoot, 'win32'));

    fakePty.emitData('Welcome\r\n> ');
    await vi.advanceTimersByTimeAsync(1500);

    const res = await manager.sendPrompt(bot.id, 'Olá');
    expect(res).toMatchObject({ ok: true });
    expect(res.queued).toBeUndefined();
    expect(fakePty.writes).toEqual(['Olá']);
    await vi.advanceTimersByTimeAsync(200);
    expect(fakePty.writes).toEqual(['Olá', '\r']);

    // Once the CLI enables bracketed paste (ESC[?2004h), long prompts are wrapped so the
    // following Enter submits instead of being swallowed into the paste
    fakePty.writes.length = 0;
    fakePty.emitData('\x1b[?2004h> ');
    await vi.advanceTimersByTimeAsync(1500);
    const longPrompt = 'x'.repeat(400);
    await manager.sendPrompt(bot.id, longPrompt);
    await vi.advanceTimersByTimeAsync(0);
    expect(fakePty.writes).toEqual([`\x1b[200~${longPrompt}\x1b[201~`]);
    await vi.advanceTimersByTimeAsync(130);
    expect(fakePty.writes).toEqual([`\x1b[200~${longPrompt}\x1b[201~`, '\r']);

    // Without bracketed paste, the Enter waits longer for long text
    fakePty.writes.length = 0;
    fakePty.emitData('\x1b[?2004l> ');
    await vi.advanceTimersByTimeAsync(1500);
    await manager.sendPrompt(bot.id, longPrompt);
    await vi.advanceTimersByTimeAsync(300);
    expect(fakePty.writes).toEqual([longPrompt]);
    await vi.advanceTimersByTimeAsync(600);
    expect(fakePty.writes).toEqual([longPrompt, '\r']);

    manager.dispose();
  });

  it('awaits in-flight process-tree cleanup when disposeAll() is called concurrently (panel close + deactivate)', async () => {
    const bot: BotConfig = {
      id: 'bot-race',
      name: '@coder',
      avatar: 'cyber-visor',
      accentColor: '#a855f7',
      cliProvider: 'claude',
      flags: '',
      role: 'Coder',
      scope: 'workspace',
    };
    const provider: CliProviderInfo = {
      id: 'claude',
      displayName: 'Claude Code',
      description: 'Claude',
      transport: 'pty',
      binaryCandidates: ['claude'],
      available: true,
      resolvedPath: '/usr/local/bin/claude',
      spawnCommand: '/usr/local/bin/claude',
      spawnBaseArgs: [],
      defaultQuickActions: [...DEFAULT_QUICK_ACTIONS],
    };

    const fakePty = createFakePtyProcess(7777);
    let finishKill!: () => void;
    let killCompleted = false;
    const terminateTree = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishKill = () => {
            killCompleted = true;
            resolve();
          };
        })
    );

    const manager = new PtyManager({
      botStore: {
        listBots: () => [bot],
        getBot: (id) => (id === bot.id ? bot : undefined),
      },
      cliDiscovery: {
        getProvider: (id) => (id === 'claude' ? provider : undefined),
        isProviderAvailable: (id) => id === 'claude',
      },
      getWorkspaceRoot: () => process.cwd(),
      ptyLoader: () => ({
        ok: true,
        module: { spawn: () => fakePty.proc },
        source: 'local',
        resolvedPath: 'node-pty',
        attempts: [],
      }),
      bootstrapDelayMs: -1,
      platform: 'win32',
      terminateTree,
    });

    await manager.startBot(bot.id);

    const firstCleanup = manager.disposeAll();
    const secondCleanup = manager.disposeAll();

    let secondResolvedEarly = false;
    void secondCleanup.then(() => {
      if (!killCompleted) {
        secondResolvedEarly = true;
      }
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(secondResolvedEarly).toBe(false);

    finishKill();
    await Promise.all([firstCleanup, secondCleanup]);
    expect(killCompleted).toBe(true);
    expect(terminateTree).toHaveBeenCalledTimes(1);

    manager.dispose();
  });

  it('prioritizes VS Code node_modules.asar/node-pty in Electron ABI fallback and returns clear rebuild diagnostic on total failure', () => {
    const abiErr = Object.assign(
      new Error('The module was compiled against a different Node.js version using NODE_MODULE_VERSION 127'),
      { code: 'ERR_DLOPEN_FAILED' }
    );
    expect(isElectronAbiError(abiErr)).toBe(true);
    expect(isElectronAbiError(new Error('ENOENT file not found'))).toBe(false);

    const appRoot = path.join('C:', 'VSCode', 'resources', 'app');
    const candidates = getVscodeBundledPtyCandidates(appRoot);
    expect(candidates).toHaveLength(3);
    // Verified Phase 2 order: node_modules.asar/node-pty BEFORE node_modules.asar.unpacked/node-pty
    expect(candidates[0]).toBe(path.join(appRoot, 'node_modules.asar', 'node-pty'));
    expect(candidates[2]).toBe(path.join(appRoot, 'node_modules.asar.unpacked', 'node-pty'));

    const bundledModule: NodePtyModule = {
      spawn: vi.fn(),
    };

    const fallbackResult = loadNodePty({
      appRoot,
      existsSync: (p) => p === candidates[0],
      requireFn: (id) => {
        if (id === 'node-pty') {
          throw abiErr;
        }
        if (id === candidates[0]) {
          return bundledModule;
        }
        throw new Error(`Unexpected require ${id}`);
      },
    });

    expect(fallbackResult.ok).toBe(true);
    if (fallbackResult.ok) {
      expect(fallbackResult.source).toBe('vscode-bundled');
      expect(fallbackResult.module).toBe(bundledModule);
      expect(fallbackResult.attempts).toHaveLength(1);
      expect(fallbackResult.attempts[0].isAbiMismatch).toBe(true);
    }

    const failedResult = loadNodePty({
      appRoot,
      existsSync: () => true,
      requireFn: () => {
        throw abiErr;
      },
    });

    expect(failedResult.ok).toBe(false);
    if (!failedResult.ok) {
      expect(failedResult.isAbiMismatch).toBe(true);
      expect(failedResult.error).toContain('npm run rebuild:electron');
      expect(failedResult.error).toContain('NODE_MODULE_VERSION');
    }
  });
});
