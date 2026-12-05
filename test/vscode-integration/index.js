'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitFor(predicate, timeoutMs = 8000, intervalMs = 50) {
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

function taskkillTree(pid) {
  return new Promise((resolve) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, () =>
      resolve()
    );
  });
}

async function run() {
  const resultPath = process.env.BOT_HUB_VSCODE_TEST_RESULT;
  const report = {
    startedAt: new Date().toISOString(),
    vscodeVersion: vscode.version,
    electronProcessVersions: process.versions,
    appRoot: vscode.env.appRoot,
    checks: [],
    ok: false,
    error: null,
  };

  const record = (name, details) => {
    report.checks.push({ name, status: 'PASS', details });
    console.log(`[VSCODE-TEST PASS] ${name}: ${JSON.stringify(details)}`);
  };

  try {
    // (a) Extension lookup & activation
    const ext = vscode.extensions.getExtension('control-bot.multi-cli-bot-hub');
    assert.ok(ext, 'Extension control-bot.multi-cli-bot-hub must be registered in Extension Host');
    const api = await ext.activate();
    assert.ok(api, 'activate() must return MultiCliBotHubApi');
    assert.equal(typeof api.loadNodePty, 'function');
    assert.ok(api.cliDiscovery && api.ptyManager && api.botStore && api.memoryService && api.handoffEngine);
    record('extension.activate', { id: ext.id, isActive: ext.isActive });

    // (b1) Primary loadNodePty() inside real VS Code Electron runtime
    const primaryLoad = api.loadNodePty();
    assert.equal(
      primaryLoad.ok,
      true,
      `loadNodePty() failed inside VS Code Electron: ${primaryLoad.ok ? '' : primaryLoad.error}`
    );
    assert.equal(typeof primaryLoad.module.spawn, 'function');
    record('nodePty.primaryLoad', {
      source: primaryLoad.source,
      resolvedPath: primaryLoad.resolvedPath,
      electronAbi: process.versions.modules,
    });

    // (b2) Verify VS Code's own bundled node-pty fallback ALSO loads cleanly inside Electron
    const fallbackLoad = api.loadNodePty({
      useCache: false,
      requireFn: (id) => {
        if (id === 'node-pty') {
          throw Object.assign(new Error('Simulated NODE_MODULE_VERSION ABI mismatch'), {
            code: 'ERR_DLOPEN_FAILED',
          });
        }
        return require(id);
      },
    });
    assert.equal(
      fallbackLoad.ok,
      true,
      `VS Code bundled node-pty fallback failed: ${fallbackLoad.ok ? '' : fallbackLoad.error}`
    );
    assert.equal(fallbackLoad.source, 'vscode-bundled');
    assert.equal(typeof fallbackLoad.module.spawn, 'function');
    record('nodePty.vscodeBundledFallback', {
      source: fallbackLoad.source,
      resolvedPath: fallbackLoad.resolvedPath,
    });

    // (c) Real Windows CMD PTY spawn + interactive echo inside VS Code Electron Host
    const cmdExe = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.tmpdir();
    const ptyProc = primaryLoad.module.spawn(cmdExe, ['/Q'], {
      name: 'xterm-256color',
      cols: 100,
      rows: 24,
      cwd,
      env: { ...process.env, TERM: 'xterm-256color', ComSpec: cmdExe },
    });

    let ptyOutput = '';
    const dataDisp = ptyProc.onData((chunk) => {
      ptyOutput += chunk;
    });

    try {
      await sleep(300);
      ptyProc.write('echo VSCODE_ELECTRON_PTY_OK');
      ptyProc.write('\r');

      const sawEcho = await waitFor(() => ptyOutput.includes('VSCODE_ELECTRON_PTY_OK'), 8000);
      assert.equal(
        sawEcho,
        true,
        `Did not receive expected echo from real cmd.exe PTY inside VS Code. Output: ${ptyOutput.slice(0, 400)}`
      );
      record('pty.realCmdEchoInElectron', {
        pid: ptyProc.pid,
        echoReceived: true,
        outputLength: ptyOutput.length,
      });
    } finally {
      dataDisp.dispose();
      try {
        ptyProc.kill();
      } catch {
        // ignore
      }
      if (ptyProc.pid > 0 && process.platform === 'win32') {
        await taskkillTree(ptyProc.pid);
      }
    }

    // (d) Commands & Secondary Side Bar WebviewViewProvider (multiCliBotHub.hubView)
    const allCommands = await vscode.commands.getCommands(true);
    for (const cmdId of [
      'multiCliBotHub.openHub',
      'multiCliBotHub.openInEditor',
      'multiCliBotHub.refreshClis',
      'multiCliBotHub.resetHandoffLock',
    ]) {
      assert.ok(allCommands.includes(cmdId), `Expected command ${cmdId} to be registered`);
    }

    await vscode.commands.executeCommand('multiCliBotHub.openHub');
    const viewActive = await waitFor(() => api.viewProvider.hasActiveView(), 5000);
    // Secondary Side Bar view should resolve cleanly (never open a center editor tab!)
    const activeTabEditors = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
    const openedCenterWebviewTab = activeTabEditors.some(
      (t) => t.label === 'Multi-CLI Bot Hub'
    );
    assert.equal(
      openedCenterWebviewTab,
      false,
      'multiCliBotHub.openHub MUST dock in Secondary Side Bar and NOT open a center editor tab'
    );
    record('sidebar.openHubAndViewProvider', {
      viewActive,
      openedCenterWebviewTab,
    });

    // (e) CliDiscoveryService inside real VS Code (100% CMD + Copilot via VS Code extension API)
    await api.ensureInitialDiscovery();
    const providers = await api.cliDiscovery.discoverAll();
    assert.equal(providers.length, 5, 'Expected 5 CLI providers');

    const copilot = providers.find((p) => p.id === 'copilot');
    assert.ok(copilot, 'Expected copilot provider');
    assert.equal(copilot.transport, 'vscode-lm', 'Copilot MUST use vscode-lm transport, not CLI');
    assert.deepEqual(copilot.binaryCandidates, [], 'Copilot must not scan CLI binaryCandidates');

    for (const p of providers) {
      if (p.id !== 'copilot') {
        assert.equal(p.transport, 'pty', `${p.id} must use pty transport`);
        if (p.resolvedPath) {
          assert.equal(
            /\.ps1$/i.test(p.resolvedPath),
            false,
            `Detected path for ${p.id} must never be .ps1: ${p.resolvedPath}`
          );
        }
      }
    }

    record('cliDiscovery.realVscodeHost', {
      providers: providers.map((p) => ({
        id: p.id,
        available: p.available,
        transport: p.transport,
        resolvedPath: p.resolvedPath,
        version: p.version,
        availableModels: p.availableModels,
      })),
    });

    // Clean up any PTYs cleanly before exiting
    await api.ptyManager.disposeAll();

    report.ok = true;
  } catch (err) {
    report.ok = false;
    report.error = err instanceof Error ? `${err.message}\n${err.stack}` : String(err);
    console.error('[VSCODE-TEST FAIL]', report.error);
    throw err;
  } finally {
    report.finishedAt = new Date().toISOString();
    if (resultPath) {
      fs.writeFileSync(resultPath, JSON.stringify(report, null, 2), 'utf8');
    }
  }
}

module.exports = { run };
