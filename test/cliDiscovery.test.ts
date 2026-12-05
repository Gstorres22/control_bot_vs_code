import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CliDiscoveryService,
  defaultIsExecutable,
  discoverCliProviders,
  getPathDirectories,
  getWindowsExecutableExtensions,
  parseVersionOutput,
  resolveExecutableOnPath,
  type CommandExecResult,
  type CommandRunner,
} from '../src/services/cliDiscovery';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-hub-cli-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('cliDiscovery — PATH & extension helpers', () => {
  it('splits PATH on Windows with quotes and case-insensitive deduplication', () => {
    const dirs = getPathDirectories(
      {
        Path: ' "C:\\Tools\\Bin" ; c:\\tools\\bin ; ; D:\\CLI\\ ',
      },
      'win32'
    );

    expect(dirs).toEqual(['C:\\Tools\\Bin', 'D:\\CLI\\']);
  });

  it('splits PATH on POSIX preserving case sensitivity', () => {
    const dirs = getPathDirectories(
      {
        PATH: '/usr/local/bin:/opt/Bin:/opt/bin:/usr/local/bin',
      },
      'linux'
    );

    expect(dirs).toEqual(['/usr/local/bin', '/opt/Bin', '/opt/bin']);
  });

  it('prioritizes native Windows executable extensions ahead of custom PATHEXT entries', () => {
    const exts = getWindowsExecutableExtensions({
      PATHEXT: '.JS;.VBS;.CMD;.EXE',
    });

    expect(exts.slice(0, 5)).toEqual(['.exe', '.cmd', '.bat', '.com', '.ps1']);
    expect(exts).toContain('.js');
    expect(exts).toContain('.vbs');
  });

  it('parses semver versions and strips ANSI sequences cleanly', () => {
    expect(parseVersionOutput('\x1b[32mclaude-code v1.2.3-beta.1\x1b[0m\n')).toBe(
      'v1.2.3-beta.1'
    );
    expect(parseVersionOutput('   ')).toBeUndefined();
    expect(parseVersionOutput('custom-build-2026')).toBe('custom-build-2026');
  });
});

describe('cliDiscovery — resolveExecutableOnPath', () => {
  it('resolves Windows .exe/.cmd/.ps1 in priority order and ignores extensionless shims', async () => {
    const existing = new Set<string>([
      'C:\\bin\\claude', // extensionless POSIX shim from npm
      'C:\\bin\\claude.cmd',
      'C:\\bin\\codex.exe',
      'C:\\bin\\devin.ps1',
    ]);

    const isExecutable = async (filePath: string): Promise<boolean> =>
      existing.has(filePath);

    const env = { PATH: 'C:\\bin' };

    expect(
      await resolveExecutableOnPath('claude', { env, platform: 'win32', isExecutable })
    ).toBe('C:\\bin\\claude.cmd');

    expect(
      await resolveExecutableOnPath('codex', { env, platform: 'win32', isExecutable })
    ).toBe('C:\\bin\\codex.exe');

    expect(
      await resolveExecutableOnPath('devin', { env, platform: 'win32', isExecutable })
    ).toBe('C:\\bin\\devin.ps1');

    expect(
      await resolveExecutableOnPath('missing', { env, platform: 'win32', isExecutable })
    ).toBeUndefined();
  });

  it('prefers .exe over .cmd in the same Windows directory', async () => {
    const existing = new Set<string>(['C:\\bin\\claude.cmd', 'C:\\bin\\claude.exe']);
    const resolved = await resolveExecutableOnPath('claude', {
      env: { PATH: 'C:\\bin' },
      platform: 'win32',
      isExecutable: async (p) => existing.has(p),
    });

    expect(resolved).toBe('C:\\bin\\claude.exe');
  });

  it('resolves POSIX binaries in PATH order', async () => {
    const existing = new Set<string>(['/usr/local/bin/claude', '/usr/bin/claude']);
    const resolved = await resolveExecutableOnPath('claude', {
      env: { PATH: '/opt/empty:/usr/local/bin:/usr/bin' },
      platform: 'darwin',
      isExecutable: async (p) => existing.has(p),
    });

    expect(resolved).toBe('/usr/local/bin/claude');
  });

  it('validates real files on disk with defaultIsExecutable', async () => {
    const dir = await makeTempDir();
    const fakeBin = path.join(dir, 'claude.exe');
    await fs.writeFile(fakeBin, 'stub', 'utf8');

    expect(await defaultIsExecutable(fakeBin, 'win32')).toBe(true);
    expect(await defaultIsExecutable(dir, 'win32')).toBe(false);
    expect(await defaultIsExecutable(path.join(dir, 'nope.exe'), 'win32')).toBe(false);
  });
});

describe('cliDiscovery — discoverCliProviders & CliDiscoveryService', () => {
  it('prefers standalone copilot binary over gh copilot when both exist', async () => {
    const existing = new Set<string>(['/usr/local/bin/copilot', '/usr/local/bin/gh']);
    const runCommand = vi.fn<CommandRunner>(async (cmd, args): Promise<CommandExecResult> => {
      if (cmd === '/usr/local/bin/copilot' && args.includes('--version')) {
        return { exitCode: 0, stdout: 'copilot 2.4.0\n', stderr: '', timedOut: false };
      }
      return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
    });

    const providers = await discoverCliProviders({
      env: { PATH: '/usr/local/bin' },
      platform: 'linux',
      isExecutable: async (p) => existing.has(p),
      runCommand,
    });

    const copilot = providers.find((p) => p.id === 'copilot');
    expect(copilot).toBeDefined();
    expect(copilot?.available).toBe(true);
    expect(copilot?.resolvedPath).toBe('/usr/local/bin/copilot');
    expect(copilot?.spawnCommand).toBe('/usr/local/bin/copilot');
    expect(copilot?.spawnBaseArgs).toEqual([]);
    expect(copilot?.version).toBe('2.4.0');
    expect(runCommand).not.toHaveBeenCalledWith(
      '/usr/local/bin/gh',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  it('detects gh copilot via `gh extension list` when standalone copilot is missing', async () => {
    const existing = new Set<string>(['C:\\Program Files\\GitHub CLI\\gh.exe']);
    const runCommand = vi.fn<CommandRunner>(async (_cmd, args): Promise<CommandExecResult> => {
      if (args[0] === 'extension' && args[1] === 'list') {
        return {
          exitCode: 0,
          stdout: 'gh copilot\tgithub/gh-copilot\tv1.1.2\n',
          stderr: '',
          timedOut: false,
        };
      }
      return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
    });

    const providers = await discoverCliProviders({
      env: { PATH: 'C:\\Program Files\\GitHub CLI' },
      platform: 'win32',
      isExecutable: async (p) => existing.has(p),
      runCommand,
    });

    const copilot = providers.find((p) => p.id === 'copilot');
    expect(copilot?.available).toBe(true);
    expect(copilot?.resolvedPath).toBe('C:\\Program Files\\GitHub CLI\\gh.exe');
    expect(copilot?.spawnCommand).toBe('C:\\Program Files\\GitHub CLI\\gh.exe');
    expect(copilot?.spawnBaseArgs).toEqual(['copilot']);
    expect(copilot?.version).toBe('v1.1.2');
  });

  it('falls back to `gh copilot --help` when `gh extension list` does not include copilot', async () => {
    const existing = new Set<string>(['/usr/bin/gh']);
    const runCommand = vi.fn<CommandRunner>(async (_cmd, args): Promise<CommandExecResult> => {
      if (args[0] === 'extension' && args[1] === 'list') {
        return { exitCode: 0, stdout: 'gh dash\tdlvh/gh-dash\tv4.0.0\n', stderr: '', timedOut: false };
      }
      if (args[0] === 'copilot' && args[1] === '--help') {
        return { exitCode: 0, stdout: 'GitHub Copilot in the CLI\n', stderr: '', timedOut: false };
      }
      if (args[0] === 'copilot' && args[1] === '--version') {
        return { exitCode: 0, stdout: 'v1.5.0', stderr: '', timedOut: false };
      }
      return { exitCode: 1, stdout: '', stderr: '', timedOut: false };
    });

    const providers = await discoverCliProviders({
      env: { PATH: '/usr/bin' },
      platform: 'linux',
      isExecutable: async (p) => existing.has(p),
      runCommand,
    });

    const copilot = providers.find((p) => p.id === 'copilot');
    expect(copilot?.available).toBe(true);
    expect(copilot?.spawnBaseArgs).toEqual(['copilot']);
    expect(copilot?.version).toBe('v1.5.0');
  });

  it('marks copilot unavailable safely when gh probes time out', async () => {
    const existing = new Set<string>(['/usr/bin/gh']);
    const runCommand = vi.fn<CommandRunner>(async (): Promise<CommandExecResult> => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
      timedOut: true,
    }));

    const providers = await discoverCliProviders({
      env: { PATH: '/usr/bin' },
      platform: 'linux',
      isExecutable: async (p) => existing.has(p),
      runCommand,
    });

    const copilot = providers.find((p) => p.id === 'copilot');
    expect(copilot?.available).toBe(false);
    expect(copilot?.resolvedPath).toBeUndefined();
  });

  it('prefers antigravity over agy and falls back to agy when antigravity is absent', async () => {
    const onlyAgy = new Set<string>(['C:\\Tools\\agy.exe']);
    const providersAgy = await discoverCliProviders({
      env: { PATH: 'C:\\Tools' },
      platform: 'win32',
      probeVersion: false,
      isExecutable: async (p) => onlyAgy.has(p),
    });

    const agyInfo = providersAgy.find((p) => p.id === 'antigravity');
    expect(agyInfo?.available).toBe(true);
    expect(agyInfo?.resolvedPath).toBe('C:\\Tools\\agy.exe');

    const both = new Set<string>(['C:\\Tools\\agy.exe', 'C:\\Tools\\antigravity.exe']);
    const providersBoth = await discoverCliProviders({
      env: { PATH: 'C:\\Tools' },
      platform: 'win32',
      probeVersion: false,
      isExecutable: async (p) => both.has(p),
    });

    const preferredInfo = providersBoth.find((p) => p.id === 'antigravity');
    expect(preferredInfo?.available).toBe(true);
    expect(preferredInfo?.resolvedPath).toBe('C:\\Tools\\antigravity.exe');
  });

  it('reports unavailable CLIs accurately and caches results in CliDiscoveryService', async () => {
    const existing = new Set<string>(['/usr/local/bin/claude']);
    const service = new CliDiscoveryService({
      env: { PATH: '/usr/local/bin' },
      platform: 'linux',
      probeVersion: false,
      isExecutable: async (p) => existing.has(p),
    });

    expect(service.getCached()).toEqual([]);
    expect(service.isProviderAvailable('claude')).toBe(false);

    const discovered = await service.discoverAll();
    expect(discovered).toHaveLength(5);
    expect(service.isProviderAvailable('claude')).toBe(true);
    expect(service.isProviderAvailable('codex')).toBe(false);
    expect(service.isProviderAvailable('copilot')).toBe(false);
    expect(service.isProviderAvailable('antigravity')).toBe(false);
    expect(service.isProviderAvailable('devin')).toBe(false);

    const devin = service.getProvider('devin');
    expect(devin?.available).toBe(false);
    expect(devin?.defaultQuickActions.length).toBeGreaterThan(0);

    // Returned snapshots must be defensive clones
    if (devin) {
      devin.available = true;
    }
    expect(service.isProviderAvailable('devin')).toBe(false);
  });
});
