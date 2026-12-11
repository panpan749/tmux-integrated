const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { TmuxControlClient } = require('../out/tmuxControlClient');

const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true; } catch { return false; } })();

test('pipe control restores output, accepts input, resizes and detaches without killing the session', { skip: !hasTmux }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-remote-control-'));
  const socket = path.join(directory, 'server');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const client = new TmuxControlClient('$0', '', '');
  try {
    tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'remote', '-x', '100', '-y', '40', '/bin/sh');
    const pane = tmux('display-message', '-p', '-t', 'remote:', '#{pane_id}');
    await client.connect({ attachOnly: true, controlProcess: {
      command: 'tmux', args: ['-S', socket, '-C', 'attach-session', '-E', '-t', 'remote'],
      cwd: directory, timeoutMs: 5000,
    } });
    assert.equal(await client.checkHealth(), true);
    const output = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Missing remote pane output')), 3000);
      client.on('output', event => {
        if (event.data.includes('REMOTE_OK')) { clearTimeout(timer); resolve(); }
      });
    });
    await client.sendCommand(`send-keys -t ${pane} "printf REMOTE_OK" Enter`);
    await output;
    assert.match(await client.capturePane(pane), /REMOTE_OK/);
    await client.resizeWindowForClient(90, 25);
    assert.equal(await client.checkHealth(), true);
    client.disconnect();
    assert.equal(tmux('has-session', '-t', 'remote'), '');
  } finally {
    client.disconnect();
    try { tmux('kill-server'); } catch {}
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('SSH/helper errors reject handshake promptly and preserve diagnostics', async () => {
  const client = new TmuxControlClient('$0', '', '');
  await assert.rejects(client.connect({ controlProcess: {
    command: process.execPath, args: ['-e', "process.stderr.write('SSH identity rejected'); process.exit(7)"],
    cwd: os.tmpdir(), timeoutMs: 5000,
  } }), /SSH identity rejected/);
  client.disconnect();
});
