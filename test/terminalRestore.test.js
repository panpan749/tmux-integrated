const assert = require('node:assert/strict');
const test = require('node:test');
const events = require('node:events');
const Module = require('node:module');

class Emitter {
  emitter = new events.EventEmitter();
  event = listener => { this.emitter.on('event', listener); return { dispose() {} }; };
  fire(value) { this.emitter.emit('event', value); }
}
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'vscode') { return { EventEmitter: Emitter }; }
  return originalLoad(request, parent, isMain);
};
const { TmuxTerminal } = require('../out/tmuxTerminalProvider');
Module._load = originalLoad;

test('attachment replaces early output with complete history before accepting newer output', async () => {
  const client = new events.EventEmitter();
  client.isConnected = () => true;
  client.removePaneDecoder = () => {};
  client.resizeWindowForClient = async () => {
    client.emit('output', { paneId: '%1', data: '\x1b[42mEARLY REDRAW' });
  };
  client.capturePaneSnapshot = async (_pane, restore) => {
    restore({
      content: 'heading\n\n\x1b[42madded\x1b[49m\n\nbody\n\n',
      cursor: { x: 3, y: 4 }, scrollTop: 0, scrollBottom: 6,
      cursorVisible: false, wrap: true, applicationCursor: true, applicationKeypad: true,
    });
    client.emit('output', { paneId: '%1', data: '\x1b[0mNEW OUTPUT' });
  };
  const terminal = new TmuxTerminal(client, undefined, {}, undefined, true,
    { windowId: '@1', paneId: '%1', windowIndex: 0 }, undefined, () => true,
    undefined, undefined, undefined, 'remote');
  const writes = [];
  terminal.onDidWrite(value => writes.push(value));
  try {
    await terminal.open({ columns: 40, rows: 7 });
    assert.equal(writes.length, 2);
    assert.ok(writes[0].startsWith('\x1b[0m'), 'reset any connection-time background');
    assert.ok(!writes.join('').includes('EARLY REDRAW'), 'early output is represented by the snapshot');
    assert.ok(writes[0].includes('heading\r\n\r\n\x1b[42madded\x1b[49m\r\n\r\nbody\r\n\r\n\x1b[0m'),
      'blank rows and color resets survive');
    assert.ok(writes[0].includes('\x1b[1;7r\x1b[5;4H'), 'restore scroll region before cursor');
    assert.ok(writes[0].includes('\x1b[?25l'), 'restore cursor visibility');
    assert.ok(writes[0].endsWith('\x1b[?1h\x1b='), 'restore application keyboard modes');
    assert.equal(writes[1], '\x1b[0mNEW OUTPUT');
  } finally {
    terminal.close();
  }
});

test('closing during capture prevents late history from redrawing the tab', async () => {
  const client = new events.EventEmitter();
  client.isConnected = () => true;
  client.removePaneDecoder = () => {};
  let terminal;
  client.capturePaneSnapshot = async (_pane, restore) => {
    terminal.close();
    restore({ content: 'late history' });
  };
  terminal = new TmuxTerminal(client, undefined, {}, undefined, true,
    { windowId: '@1', paneId: '%1', windowIndex: 0 }, undefined, () => true,
    undefined, undefined, undefined, 'remote');
  const writes = [];
  terminal.onDidWrite(value => writes.push(value));
  await terminal.open(undefined);
  assert.deepEqual(writes, []);
});
