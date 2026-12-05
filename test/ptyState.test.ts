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

describe('ptyManager — ANSI stripping, flag parsing, waiting_input detector, bootstrap & spawn', () => {
  it('strips CSI, OSC, and control escape sequences cleanly', () => {
    const raw = '\x1b]0;Claude Code\x07\x1b[1;33mApprove\x1b[0m command? \x1b[32m[y/n]\x1b[0m';
    expect(stripAnsi(raw)).toBe('Approve command? [y/n]');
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

  it('detects interactive waiting_input prompts ([y/n], Approve, Allow, Press Enter, ? ›) without false positives', () => {
    expect(detectWaitingInputPrompt('\x1b[33mApply patch to src/app.ts? [y/n]\x1b[0m')).toContain(
      '[y/n]'
    );
    expect(detectWaitingInputPrompt('Run shell command `rm -rf dist`? (Y/n)')).toContain('(Y/n)');
    expect(detectWaitingInputPrompt('Approve tool call?')).toBe('Approve tool call?');
    expect(detectWaitingInputPrompt('1. Allow once')).toBe('1. Allow once');
    expect(detectWaitingInputPrompt('Allow')).toBe('Allow');
    expect(detectWaitingInputPrompt('Press Enter to continue')).toBe('Press Enter to continue');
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

  it('wraps Windows .cmd/.bat/.ps1 binaries properly and prepends spawnBaseArgs', () => {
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

    const ps1Inv = resolveSpawnInvocation(
      { spawnCommand: 'C:\\bin\\devin.ps1', spawnBaseArgs: [] },
      '--fast',
      'win32',
      {}
    );
    expect(ps1Inv).toEqual({
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\bin\\devin.ps1', '--fast'],
    });

    const ghCopilotInv = resolveSpawnInvocation(
      { spawnCommand: '/usr/bin/gh', spawnBaseArgs: ['copilot'] },
      'suggest --target shell',
      'linux',
      {}
    );
    expect(ghCopilotInv).toEqual({
      command: '/usr/bin/gh',
      args: ['copilot', 'suggest', '--target', 'shell'],
    });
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

    // Active output puts bot into working
    tracker.onOutputChunk('Reading codebase...\n');
    expect(tracker.getView().state).toBe('working');

    // After quiet debounce with no prompt -> idle
    vi.advanceTimersByTime(1000);
    expect(tracker.getView().state).toBe('idle');

    // Interactive approval prompt -> working, then after quiet -> waiting_input
    tracker.onOutputChunk('\x1b[33mAllow editing package.json? [y/n]\x1b[0m');
    expect(tracker.getView().state).toBe('working');
    vi.advanceTimersByTime(1000);
    expect(tracker.getView().state).toBe('waiting_input');
    expect(tracker.getView().waitingReason).toContain('[y/n]');

    // User approves -> immediately clears waiting_input and goes back to working
    tracker.onUserInput('y');
    expect(tracker.getView().state).toBe('working');
    expect(tracker.getView().waitingReason).toBeUndefined();
    vi.advanceTimersByTime(1000);
    expect(tracker.getView().state).toBe('idle');

    // Directional handoff pulse -> reverts to idle after duration
    tracker.triggerHandoff('bot-coder', '@coder', 2000);
    expect(tracker.getView().state).toBe('handoff');
    expect(tracker.getView().handoffTargetId).toBe('bot-coder');
    expect(tracker.getView().handoffTargetName).toBe('@coder');

    vi.advanceTimersByTime(2000);
    expect(tracker.getView().state).toBe('idle');
    expect(tracker.getView().handoffTargetId).toBeUndefined();

    // Non-zero unexpected exit -> error
    tracker.markExited(1, false);
    expect(tracker.getView().state).toBe('error');
    expect(tracker.getView().errorMessage).toContain('1');

    // Clean exit -> stopped
    tracker.markStarted();
    tracker.markExited(0, false);
    expect(tracker.getView().state).toBe('stopped');

    expect(observed).toContain('waiting_input');
    expect(observed).toContain('handoff');
    expect(observed).toContain('error');
    tracker.dispose();
  });
});

describe('ptyManager — terminateProcessTree, PtyManager lifecycle & Electron ABI loader', () => {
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

  it('spawns PTY with xterm-256color, injects bootstrap, streams data, and cleans up process trees on disposeAll()/dispose()', async () => {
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
      binaryCandidates: ['claude'],
      available: true,
      resolvedPath: '/usr/local/bin/claude',
      spawnCommand: '/usr/local/bin/claude',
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
      platform: 'linux',
      terminateTree,
    });

    const receivedData: string[] = [];
    const dataSub = manager.onPtyData((e) => receivedData.push(e.data));

    const snapshot = await manager.startBot(bot.id, 100, 30);
    expect(snapshot.state).toBe('idle');
    expect(snapshot.pid).toBe(5555);
    expect(spawnMock).toHaveBeenCalledWith(
      '/usr/local/bin/claude',
      ['--model', 'sonnet'],
      expect.objectContaining({
        name: 'xterm-256color',
        cols: 100,
        rows: 30,
        env: expect.objectContaining({ TERM: 'xterm-256color' }),
      })
    );

    // PTY stdout streams directly to listeners and triggers auto-bootstrap after 500ms
    fakePty.emitData('Claude Code ready\r\n');
    expect(receivedData).toEqual(['Claude Code ready\r\n']);

    vi.advanceTimersByTime(500);
    expect(fakePty.writes).toHaveLength(1);
    expect(fakePty.writes[0]).toContain(BOOTSTRAP_MEMORY_DIRECTIVE);
    expect(fakePty.writes[0]).toContain('Papel: Definir arquitetura.');

    // Quick Action write & resize pass directly to PTY
    expect(manager.write(bot.id, '\x1b[Z')).toBe(true);
    expect(fakePty.writes[1]).toBe('\x1b[Z');
    manager.resize(bot.id, 140, 40);
    expect(fakePty.resizes).toEqual([{ cols: 140, rows: 40 }]);

    // dispose() invokes process-tree cleanup
    manager.dispose();
    expect(terminateTree).toHaveBeenCalledTimes(1);
    expect(terminateTree).toHaveBeenCalledWith(fakePty.proc, 'linux');
    expect(manager.isRunning(bot.id)).toBe(false);

    dataSub.dispose();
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
      displayName: 'Claude',
      description: 'Claude',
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

    // Simulates BotHubPanel.dispose() firing void disposeAll() right before deactivate() awaits disposeAll()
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

  it('handles Electron ABI mismatch in ptyLoader by falling back to VS Code bundled node-pty or returning clear rebuild diagnostic', () => {
    const abiErr = Object.assign(
      new Error('The module was compiled against a different Node.js version using NODE_MODULE_VERSION 127'),
      { code: 'ERR_DLOPEN_FAILED' }
    );
    expect(isElectronAbiError(abiErr)).toBe(true);
    expect(isElectronAbiError(new Error('ENOENT file not found'))).toBe(false);

    const appRoot = path.join('C:', 'VSCode', 'resources', 'app');
    const candidates = getVscodeBundledPtyCandidates(appRoot);
    expect(candidates).toHaveLength(3);

    const bundledModule: NodePtyModule = {
      spawn: vi.fn(),
    };

    // Fallback succeeds when local throws ABI error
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

    // Both fail -> surfaces clear npm run rebuild:electron diagnostic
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
