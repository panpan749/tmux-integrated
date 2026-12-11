const assert = require('node:assert/strict');
const test = require('node:test');
const os = require('node:os');
const { JsonLineReader, JsonPushReader } = require('../out/arnoldBridge');

test('sequential refreshes reuse one process, coalesce overlapping reads and preserve UTF-8', async () => {
  const reader = new JsonLineReader({
    command: process.execPath,
    args: ['-e', `
      let count = 0;
      require('node:readline').createInterface({input:process.stdin}).on('line', () => {
        const b = Buffer.from(JSON.stringify({pid:process.pid, count:++count, name:'机器中文'})+'\\n');
        for (const byte of b) process.stdout.write(Buffer.from([byte]));
      });
    `],
    cwd: os.tmpdir(), timeoutMs: 3000,
  });
  try {
    const first = reader.read();
    assert.equal(reader.read(), first);
    const a = await first, b = await reader.read();
    assert.equal(a.pid, b.pid);
    assert.equal(a.count, 1);
    assert.equal(b.count, 2);
    assert.equal(b.name, '机器中文');
  } finally { reader.dispose(); }
});

test('disposing a reader aborts an outstanding request', async () => {
  const reader = new JsonLineReader({
    command: process.execPath, args: ['-e', 'process.stdin.resume()'], cwd: os.tmpdir(), timeoutMs: 3000,
  });
  const pending = assert.rejects(reader.read(), /closed/);
  reader.dispose();
  await pending;
  assert.equal(reader.closed, true);
});

test('event stream updates arrive without sending a poll request', async () => {
  const values = [];
  let reader;
  try {
    await new Promise((resolve, reject) => {
      reader = new JsonPushReader({
        command: process.execPath, cwd: os.tmpdir(), timeoutMs: 3000,
        args: ['-e', `
          process.stdin.on('data',()=>{process.stderr.write('Unexpected polling request');process.exit(9)});
          process.stdout.write(JSON.stringify({revision:1})+'\\n');
          setTimeout(()=>process.stdout.write(JSON.stringify({revision:2})+'\\n'),20);
        `],
      }, value => { values.push(value.revision); if (values.length === 2) resolve(); }, reject);
    });
    assert.deepEqual(values, [1, 2]);
  } finally { reader?.dispose(); }
});
