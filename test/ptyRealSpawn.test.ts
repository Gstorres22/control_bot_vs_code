import { describe, expect, it } from 'vitest';
import { loadNodePty } from '../src/services/ptyLoader';
import { PtyManager, stripAnsi } from '../src/services/ptyManager';
import {
  DEFAULT_QUICK_ACTIONS,
  type BotConfig,
  type BotRuntimeState,
  type CliProviderInfo,
} from '../src/shared/types';

const isWindows = process.platform === 'win32';

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 8000,
  intervalMs = 40
): Promise<boolean> {
  return new Promise((resolve) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - start >= timeoutMs) {
        clearInterval(timer);
        resolve(false);
      }
    }, intervalMs);
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!isWindows)('ptyRealSpawn — real Windows CMD PTY end-to-end via node-pty', () => {
  it('spawns real cmd.exe via PtyManager, echoes BOT_HUB_OK via sendPrompt, transitions states, and kills process tree on disposeAll()', async () => {
    const loaded = loadNodePty();
    expect(loaded.ok).toBe(true);

    const cmdExe = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
    const bot: BotConfig = {
      id: 'bot-real-cmd',
      name: '@cmd-test',
      avatar: 'grok-orb',
      accentColor: '#38bdf8',
      cliProvider: 'claude',
      flags: '/Q',
      role: 'Real CMD test',
      scope: 'workspace',
    };

    const provider: CliProviderInfo = {
      id: 'claude',
      displayName: 'CMD Real Test',
      description: 'Real Windows CMD',
      transport: 'pty',
      binaryCandidates: ['cmd.exe'],
      available: true,
      resolvedPath: cmdExe,
      spawnCommand: cmdExe,
      spawnBaseArgs: [],
      defaultQuickActions: [...DEFAULT_QUICK_ACTIONS],
    };

    const manager = new PtyManager({
      botStore: {
        listBots: () => [bot],
        getBot: (id) => (id === bot.id ? bot : undefined),
      },
      cliDiscovery: {
        getProvider: () => provider,
        isProviderAvailable: () => true,
      },
      getWorkspaceRoot: () => process.cwd(),
      bootstrapDelayMs: -1,
      workingDebounceMs: 350,
    });

    let accumulated = '';
    const seenStates: BotRuntimeState[] = [];
    const dataSub = manager.onPtyData((e) => {
      accumulated += stripAnsi(e.data);
    });
    const stateSub = manager.onSessionChange((snap) => {
      seenStates.push(snap.state);
    });

    try {
      const sendRes = await manager.sendPrompt(bot.id, 'echo BOT_HUB_OK');
      expect(sendRes.ok).toBe(true);

      const session = manager.getSession(bot.id);
      const pid = session?.pid;
      expect(typeof pid).toBe('number');
      expect((pid ?? 0) > 0).toBe(true);

      const sawEcho = await waitForCondition(() => accumulated.includes('BOT_HUB_OK'), 8000);
      expect(sawEcho).toBe(true);

      // Wait for workingDebounceMs so state settles back to idle
      const settledIdle = await waitForCondition(
        () => manager.getSession(bot.id)?.state === 'idle',
        4000
      );
      expect(settledIdle).toBe(true);
      expect(seenStates).toContain('working');
      expect(seenStates).toContain('idle');

      // disposeAll() must kill the real cmd.exe process tree cleanly
      await manager.disposeAll();
      expect(manager.isRunning(bot.id)).toBe(false);
      expect(manager.getSession(bot.id)?.state).toBe('stopped');

      if (pid) {
        const exited = await waitForCondition(() => !isPidAlive(pid), 4000);
        expect(exited).toBe(true);
      }
    } finally {
      dataSub.dispose();
      stateSub.dispose();
      await manager.disposeAll();
      manager.dispose();
    }
  }, 20000);
});
