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
  type CopilotExtensionProbe,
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

describe('cliDiscovery — PATH & 100% CMD extension helpers', () => {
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

  it('prioritizes CMD-compatible extensions (.exe/.cmd/.bat/.com) and strictly excludes .ps1 scripts', () => {
    const exts = getWindowsExecutableExtensions({
      PATHEXT: '.PS1;.PSC1;.PSM1;.PSD1;.JS;.VBS;.CMD;.EXE',
    });

    expect(exts.slice(0, 4)).toEqual(['.exe', '.cmd', '.bat', '.com']);
    expect(exts).not.toContain('.ps1');
    expect(exts).not.toContain('.psc1');
    expect(exts).not.toContain('.psm1');
    expect(exts).not.toContain('.psd1');
    expect(exts).toContain('.js');
  });

  it('parses semver versions and strips ANSI sequences cleanly', () => {
    expect(parseVersionOutput('\x1b[32mclaude-code v1.2.3-beta.1\x1b[0m\n')).toBe(
      'v1.2.3-beta.1'
    );
    expect(parseVersionOutput('   ')).toBeUndefined();
    expect(parseVersionOutput('custom-build-2026')).toBe('custom-build-2026');
  });
});

describe('cliDiscovery — resolveExecutableOnPath (CMD-only on Windows)', () => {
  it('resolves Windows .exe/.cmd/.bat in priority order and ignores extensionless shims AND .ps1 scripts', async () => {
    const existing = new Set<string>([
      'C:\\bin\\claude', // extensionless POSIX shim from npm
      'C:\\bin\\claude.cmd',
      'C:\\bin\\codex.exe',
      'C:\\bin\\devin.ps1', // MUST be ignored (zero PowerShell)
      'C:\\bin\\agy.bat',
    ]);

    const isExecutable = async (filePath: string): Promise<boolean> =>
      existing.has(filePath);

    const env = { PATH: 'C:\\bin', PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1' };

    expect(
      await resolveExecutableOnPath('claude', { env, platform: 'win32', isExecutable })
    ).toBe('C:\\bin\\claude.cmd');

    expect(
      await resolveExecutableOnPath('codex', { env, platform: 'win32', isExecutable })
    ).toBe('C:\\bin\\codex.exe');

    // .ps1 must NEVER resolve on Windows
    expect(
      await resolveExecutableOnPath('devin', { env, platform: 'win32', isExecutable })
    ).toBeUndefined();
    expect(
      await resolveExecutableOnPath('C:\\bin\\devin.ps1', { env, platform: 'win32', isExecutable })
    ).toBeUndefined();

    expect(
      await resolveExecutableOnPath('agy', { env, platform: 'win32', isExecutable })
    ).toBe('C:\\bin\\agy.bat');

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

  it('validates real files on disk with defaultIsExecutable and rejects .ps1 on Windows', async () => {
    const dir = await makeTempDir();
    const fakeExe = path.join(dir, 'claude.exe');
    const fakeCmd = path.join(dir, 'codex.cmd');
    const fakePs1 = path.join(dir, 'blocked.ps1');
    await fs.writeFile(fakeExe, 'stub', 'utf8');
    await fs.writeFile(fakeCmd, '@echo off\r\n', 'utf8');
    await fs.writeFile(fakePs1, 'Write-Host hi\r\n', 'utf8');

    expect(await defaultIsExecutable(fakeExe, 'win32')).toBe(true);
    expect(await defaultIsExecutable(fakeCmd, 'win32')).toBe(true);
    expect(await defaultIsExecutable(fakePs1, 'win32')).toBe(false);
    expect(await defaultIsExecutable(dir, 'win32')).toBe(false);
    expect(await defaultIsExecutable(path.join(dir, 'nope.exe'), 'win32')).toBe(false);
  });
});

describe('cliDiscovery — discoverCliProviders & CliDiscoveryService', () => {
  it('discovers GitHub Copilot ONLY via VS Code extension probe (never PATH binaries)', async () => {
    const existing = new Set<string>(['/usr/local/bin/copilot', '/usr/local/bin/gh', '/usr/local/bin/claude']);
    const runCommand = vi.fn<CommandRunner>(async (_cmd, _args): Promise<CommandExecResult> => ({
      exitCode: 0,
      stdout: 'v1.0.50\n',
      stderr: '',
      timedOut: false,
    }));

    const copilotProbe = vi.fn<CopilotExtensionProbe>(async () => ({
      available: true,
      extensionId: 'github.copilot-chat',
      extensionVersion: '0.25.0',
      availableModels: ['gpt-4o', 'claude-3.5-sonnet'],
    }));

    const providers = await discoverCliProviders({
      env: { PATH: '/usr/local/bin' },
      platform: 'linux',
      isExecutable: async (p) => existing.has(p),
      runCommand,
      copilotProbe,
    });

    const copilot = providers.find((p) => p.id === 'copilot');
    expect(copilot).toBeDefined();
    expect(copilot?.available).toBe(true);
    expect(copilot?.transport).toBe('vscode-lm');
    expect(copilot?.extensionId).toBe('github.copilot-chat');
    expect(copilot?.resolvedPath).toBe('vscode://github.copilot-chat');
    expect(copilot?.availableModels).toEqual(['gpt-4o', 'claude-3.5-sonnet']);
    expect(copilot?.binaryCandidates).toEqual([]);
    expect(copilot?.version).toContain('Extensão VS Code');
    expect(copilot?.version).toContain('gpt-4o');

    // Never invoked PATH `copilot` or `gh` CLI
    expect(runCommand).not.toHaveBeenCalledWith(
      '/usr/local/bin/copilot',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
    expect(runCommand).not.toHaveBeenCalledWith(
      '/usr/local/bin/gh',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );

    const claude = providers.find((p) => p.id === 'claude');
    expect(claude?.available).toBe(true);
    expect(claude?.transport).toBe('pty');
    expect(claude?.resolvedPath).toBe('/usr/local/bin/claude');
  });

  it('marks Copilot unavailable even if `copilot` or `gh` CLI exists on PATH when VS Code extension is absent', async () => {
    const existing = new Set<string>(['C:\\bin\\copilot.exe', 'C:\\bin\\gh.exe']);
    const providers = await discoverCliProviders({
      env: { PATH: 'C:\\bin' },
      platform: 'win32',
      probeVersion: false,
      isExecutable: async (p) => existing.has(p),
      copilotProbe: async () => ({ available: false, availableModels: [] }),
    });

    const copilot = providers.find((p) => p.id === 'copilot');
    expect(copilot?.available).toBe(false);
    expect(copilot?.transport).toBe('vscode-lm');
    expect(copilot?.resolvedPath).toBeUndefined();
  });

  it('prefers antigravity over agy and falls back to agy when antigravity is absent', async () => {
    const onlyAgy = new Set<string>(['C:\\Tools\\agy.exe']);
    const providersAgy = await discoverCliProviders({
      env: { PATH: 'C:\\Tools' },
      platform: 'win32',
      probeVersion: false,
      isExecutable: async (p) => onlyAgy.has(p),
      copilotProbe: async () => ({ available: false, availableModels: [] }),
    });

    const agyInfo = providersAgy.find((p) => p.id === 'antigravity');
    expect(agyInfo?.available).toBe(true);
    expect(agyInfo?.transport).toBe('pty');
    expect(agyInfo?.resolvedPath).toBe('C:\\Tools\\agy.exe');

    const both = new Set<string>(['C:\\Tools\\agy.exe', 'C:\\Tools\\antigravity.exe']);
    const providersBoth = await discoverCliProviders({
      env: { PATH: 'C:\\Tools' },
      platform: 'win32',
      probeVersion: false,
      isExecutable: async (p) => both.has(p),
      copilotProbe: async () => ({ available: false, availableModels: [] }),
    });

    const preferredInfo = providersBoth.find((p) => p.id === 'antigravity');
    expect(preferredInfo?.available).toBe(true);
    expect(preferredInfo?.resolvedPath).toBe('C:\\Tools\\antigravity.exe');
  });

  it('reports unavailable CLIs accurately and caches defensive clones in CliDiscoveryService', async () => {
    const existing = new Set<string>(['/usr/local/bin/claude']);
    const service = new CliDiscoveryService({
      env: { PATH: '/usr/local/bin' },
      platform: 'linux',
      probeVersion: false,
      isExecutable: async (p) => existing.has(p),
      copilotProbe: async () => ({ available: false, availableModels: [] }),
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
    expect(devin?.transport).toBe('pty');
    expect(devin?.defaultQuickActions.length).toBeGreaterThan(0);

    if (devin) {
      devin.available = true;
    }
    expect(service.isProviderAvailable('devin')).toBe(false);
  });
});
