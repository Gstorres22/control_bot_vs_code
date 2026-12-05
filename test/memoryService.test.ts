import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MEMORY_TEMPLATES,
  GIT_EXCLUDE_ENTRY,
  MemoryService,
  ensureGitInfoExclude,
  initializeMemoriaDirectory,
  isMemoriaGitExcluded,
  readMemoriaSnapshot,
  resolveGitExcludePath,
} from '../src/services/memoryService';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'bot-hub-mem-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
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

describe('memoryService — .memoria/ initialization & idempotency', () => {
  it('creates .memoria/ with contexto_geral.md, handoffs.log, and pendencias.md', async () => {
    const workspace = await makeTempDir();
    await fs.mkdir(path.join(workspace, '.git', 'info'), { recursive: true });

    const snapshot = await initializeMemoriaDirectory(workspace);

    expect(snapshot.initialized).toBe(true);
    expect(snapshot.gitExcluded).toBe(true);
    expect(snapshot.contextoGeral).toBe(DEFAULT_MEMORY_TEMPLATES['contexto_geral.md']);
    expect(snapshot.handoffsLog).toBe(DEFAULT_MEMORY_TEMPLATES['handoffs.log']);
    expect(snapshot.pendencias).toBe(DEFAULT_MEMORY_TEMPLATES['pendencias.md']);

    const excludeContent = await fs.readFile(
      path.join(workspace, '.git', 'info', 'exclude'),
      'utf8'
    );
    expect(excludeContent).toContain(GIT_EXCLUDE_ENTRY);
  });

  it('is strictly idempotent and NEVER overwrites existing .memoria/ files', async () => {
    const workspace = await makeTempDir();
    await fs.mkdir(path.join(workspace, '.git', 'info'), { recursive: true });

    await initializeMemoriaDirectory(workspace);

    const customContext = '# Contexto Personalizado\nNão sobrescrever!\n';
    const customLog = '# Log existente\n[2026-01-01T00:00:00.000Z] @a -> @b | ok\n';
    const customPendencias = '- [x] Tarefa preservada\n';

    await fs.writeFile(
      path.join(workspace, '.memoria', 'contexto_geral.md'),
      customContext,
      'utf8'
    );
    await fs.writeFile(
      path.join(workspace, '.memoria', 'handoffs.log'),
      customLog,
      'utf8'
    );
    await fs.writeFile(
      path.join(workspace, '.memoria', 'pendencias.md'),
      customPendencias,
      'utf8'
    );

    // Re-initialize twice
    const second = await initializeMemoriaDirectory(workspace);
    const third = await initializeMemoriaDirectory(workspace);

    expect(second.contextoGeral).toBe(customContext);
    expect(second.handoffsLog).toBe(customLog);
    expect(second.pendencias).toBe(customPendencias);
    expect(third.contextoGeral).toBe(customContext);

    const excludeContent = await fs.readFile(
      path.join(workspace, '.git', 'info', 'exclude'),
      'utf8'
    );
    const occurrences = excludeContent
      .split(/\r?\n/)
      .filter((line) => line.trim() === GIT_EXCLUDE_ENTRY).length;
    expect(occurrences).toBe(1);
  });
});

describe('memoryService — .git/info/exclude handling (normal, worktree, non-git)', () => {
  it('appends .memoria/ to normal .git/info/exclude without duplicating existing entries', async () => {
    const workspace = await makeTempDir();
    const excludeFile = path.join(workspace, '.git', 'info', 'exclude');
    await fs.mkdir(path.dirname(excludeFile), { recursive: true });
    // Existing file without trailing newline and with a commented-out .memoria/
    await fs.writeFile(excludeFile, '# .memoria/\n*.tmp', 'utf8');

    expect(await isMemoriaGitExcluded(workspace)).toBe(false);
    expect(await ensureGitInfoExclude(workspace)).toBe(true);
    expect(await isMemoriaGitExcluded(workspace)).toBe(true);

    // Calling again must not duplicate
    expect(await ensureGitInfoExclude(workspace)).toBe(true);

    const content = await fs.readFile(excludeFile, 'utf8');
    expect(content).toBe('# .memoria/\n*.tmp\n.memoria/\n');
  });

  it('recognizes .memoria without trailing slash as already excluded', async () => {
    const workspace = await makeTempDir();
    const excludeFile = path.join(workspace, '.git', 'info', 'exclude');
    await fs.mkdir(path.dirname(excludeFile), { recursive: true });
    await fs.writeFile(excludeFile, '.memoria\n', 'utf8');

    expect(await isMemoriaGitExcluded(workspace)).toBe(true);
    expect(await ensureGitInfoExclude(workspace)).toBe(true);

    const content = await fs.readFile(excludeFile, 'utf8');
    expect(content).toBe('.memoria\n');
  });

  it('resolves and updates commondir/info/exclude for linked Git worktrees', async () => {
    const root = await makeTempDir('bot-hub-worktree-');
    const mainGitDir = path.join(root, 'main-repo', '.git');
    const worktreeGitDir = path.join(mainGitDir, 'worktrees', 'feat-branch');
    const worktreeWorkspace = path.join(root, 'feat-worktree');

    await fs.mkdir(path.join(mainGitDir, 'info'), { recursive: true });
    await fs.mkdir(worktreeGitDir, { recursive: true });
    await fs.mkdir(worktreeWorkspace, { recursive: true });

    // Linked worktree has .git pointer file and commondir pointing back to main .git
    await fs.writeFile(
      path.join(worktreeWorkspace, '.git'),
      `gitdir: ${worktreeGitDir}\n`,
      'utf8'
    );
    await fs.writeFile(path.join(worktreeGitDir, 'commondir'), '../..\n', 'utf8');

    const resolvedExclude = await resolveGitExcludePath(worktreeWorkspace);
    expect(resolvedExclude).toBe(path.join(mainGitDir, 'info', 'exclude'));

    const snapshot = await initializeMemoriaDirectory(worktreeWorkspace);
    expect(snapshot.initialized).toBe(true);
    expect(snapshot.gitExcluded).toBe(true);

    const excludeContent = await fs.readFile(
      path.join(mainGitDir, 'info', 'exclude'),
      'utf8'
    );
    expect(excludeContent).toContain('.memoria/');
  });

  it('resolves gitdir/info/exclude for .git pointer file without commondir (submodule)', async () => {
    const root = await makeTempDir('bot-hub-submodule-');
    const moduleGitDir = path.join(root, 'modules', 'sub');
    const subWorkspace = path.join(root, 'sub-workspace');

    await fs.mkdir(moduleGitDir, { recursive: true });
    await fs.mkdir(subWorkspace, { recursive: true });

    await fs.writeFile(
      path.join(subWorkspace, '.git'),
      'gitdir: ../modules/sub\n',
      'utf8'
    );

    const resolvedExclude = await resolveGitExcludePath(subWorkspace);
    expect(resolvedExclude).toBe(path.join(moduleGitDir, 'info', 'exclude'));

    expect(await ensureGitInfoExclude(subWorkspace)).toBe(true);
    expect(await isMemoriaGitExcluded(subWorkspace)).toBe(true);
  });

  it('handles non-git workspaces gracefully without throwing', async () => {
    const workspace = await makeTempDir('bot-hub-nongit-');

    expect(await resolveGitExcludePath(workspace)).toBeUndefined();
    expect(await ensureGitInfoExclude(workspace)).toBe(false);

    const snapshot = await initializeMemoriaDirectory(workspace);
    expect(snapshot.initialized).toBe(true);
    expect(snapshot.gitExcluded).toBe(false);
  });
});

describe('memoryService — MemoryService class operations', () => {
  it('initializes, updates files, appends handoff log, emits changes, and resolves file paths', async () => {
    const workspace = await makeTempDir();
    await fs.mkdir(path.join(workspace, '.git'), { recursive: true });

    const service = new MemoryService(workspace);
    const updates: number[] = [];
    const sub = service.onDidChange((snap) => {
      updates.push(snap.updatedAt);
    });

    const initial = await service.ensureInitialized();
    expect(initial.initialized).toBe(true);
    expect(initial.gitExcluded).toBe(true);
    expect(service.getFilePath('contexto_geral.md')).toBe(
      path.join(workspace, '.memoria', 'contexto_geral.md')
    );

    const updated = await service.updateFile('pendencias.md', '- [ ] Validar build\n');
    expect(updated.pendencias).toBe('- [ ] Validar build\n');

    const withLog = await service.appendHandoffLog(
      '[2026-01-01T12:00:00.000Z] @arquiteto -> @coder (source=user, turno=0) | Implementar API'
    );
    expect(withLog.handoffsLog).toContain('@arquiteto -> @coder');
    expect(withLog.handoffsLog).toContain('Implementar API');

    const diskRead = await readMemoriaSnapshot(workspace);
    expect(diskRead.pendencias).toBe('- [ ] Validar build\n');
    expect(diskRead.handoffsLog).toContain('Implementar API');
    expect(updates.length).toBeGreaterThanOrEqual(3);

    sub.dispose();
    service.dispose();
  });
});
