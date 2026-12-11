const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ArnoldBridge } = require('../out/arnoldBridge');
const target = Buffer.from(JSON.stringify({ protocol: 'arnold-tmux', protocol_version: 1,
  cluster_id: 'cluster', node_id: 'node', session_id: '$1' })).toString('base64url');

test('one-shot rename passes a literal name, validates its receipt and survives hiding discovery', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arnold-mutation-'));
  const bridge = new ArnoldBridge(directory);
  const recorded = path.join(directory, 'args.json');
  bridge.control = (args, timeoutMs) => ({
    command: process.execPath, cwd: directory, timeoutMs,
    args: ['-e', `
      const args=process.argv.slice(1);
      require('node:fs').writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(args));
      const t=JSON.parse(Buffer.from(args[args.indexOf('--target')+1], 'base64url').toString());
      setTimeout(()=>process.stdout.write(JSON.stringify({...t, action:args[0], applied:true})+'\\n'),20);
    `, ...args],
  });
  try {
    const name = "- literal 'quote'; $HOME";
    const pending = bridge.mutateSession('rename', target, 3000, name);
    bridge.stopReaders();
    await pending;
    const args = JSON.parse(fs.readFileSync(recorded, 'utf8'));
    assert.deepEqual(args, ['rename', '--target', target, `--name=${name}`]);
  } finally { bridge.dispose(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('lost deletion receipt reports uncertainty and never automatically repeats the mutation', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arnold-mutation-'));
  const bridge = new ArnoldBridge(directory);
  const marker = path.join(directory, 'attempts');
  bridge.control = (_args, timeoutMs) => ({
    command: process.execPath, cwd: directory, timeoutMs,
    args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'once\\n'); process.exit(7)`],
  });
  try {
    await assert.rejects(bridge.mutateSession('delete', target, 3000), /不会自动重试/);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'once\n');
  } finally { bridge.dispose(); fs.rmSync(directory, { recursive: true, force: true }); }
});
