const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const events = require('node:events');
const commands = new Map();
const terminals = [];
const clients = [];
const errors = [];
let renameInput, deleteChoice, warningText;
class Emitter {
  emitter = new events.EventEmitter();
  event = listener => {
    this.emitter.on('event', listener);
    return { dispose: () => this.emitter.off('event', listener) };
  };
  fire(value) { this.emitter.emit('event', value); }
  dispose() { this.emitter.removeAllListeners(); }
}
const closed = new Emitter();
const active = new Emitter();
const configuration = new Emitter();
const disposable = () => ({ dispose() {} });
class Client extends events.EventEmitter {
  constructor() { super(); clients.push(this); this.commands = []; }
  setVersion() {}
  async connect(options) {
    this.target = JSON.parse(Buffer.from(options.controlProcess.args.at(-1), 'base64url').toString());
    this.connected = true;
  }
  async sendCommand(command) {
    this.commands.push(command);
    const t = this.target;
    return [`${t.server_pid} ${t.session_id} ${t.window_id} ${t.pane_id}`];
  }
  async sendCommandList(commands) { this.commands.push(...commands); return []; }
  async checkHealth() { return this.connected; }
  isConnected() { return this.connected; }
  async capturePane() { return 'existing output'; }
  async capturePaneSnapshot(_pane, restore) {
    restore({ content: 'existing output', cursor: { x: 0, y: 0 }, scrollTop: 0, scrollBottom: 23,
      cursorVisible: true, wrap: true });
  }
  async getPaneCursor() { return { x: 0, y: 0 }; }
  async resizeWindowForClient() {}
  removePaneDecoder() {}
  disconnect() { this.connected = false; }
}
const vscode = {
  EventEmitter: Emitter, TreeItem: class { constructor(label, state) { this.label = label; this.collapsibleState = state; } },
  ThemeIcon: class {}, TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  workspace: {
    getConfiguration: () => ({ get: () => '/shared/arnold' }),
    onDidChangeConfiguration: configuration.event,
  },
  commands: { registerCommand(id, action) { commands.set(id, action); return disposable(); } },
  window: {
    onDidCloseTerminal: closed.event, onDidChangeActiveTerminal: active.event,
    showErrorMessage: async message => errors.push(message),
    showInputBox: async () => renameInput,
    showWarningMessage: async message => { warningText = message; return deleteChoice; },
    showQuickPick: async items => items[1],
    createTerminal(options) {
      const terminal = { name: options.name, creationOptions: options, processId: Promise.resolve(undefined),
        show() { this.shown = (this.shown || 0) + 1; },
        dispose() { options.pty.close(); closed.fire(this); } };
      terminals.push(terminal);
      return terminal;
    },
  },
};
const load = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'vscode') return vscode;
  if (request === './tmuxControlClient') return { TmuxControlClient: Client, CommandFlags: {} };
  return load(request, parent, isMain);
};
const { ArnoldTreeProvider } = require('../out/arnoldTreeProvider');
Module._load = load;

test('flat cached tree discovers newly created sessions automatically and preserves remote attachment', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const localChange = new Emitter();
  const local = { onDidChangeTreeData: localChange.event, getChildren: async () => [{ directory: '/local', windows: [] }],
    getTreeItem: value => value, refresh() {}, setVisible() {}, setEventDriven() {} };
  const provider = new ArnoldTreeProvider(local, () => {});
  provider.bridge.subscribeLocal = () => ({ closed: false, dispose() {} });
  let listings = 0;
  let created = false;
  let renamed = 'session';
  let deleted = false;
  const mutations = [];
  const node = id => ({ node_id: id, hostname: id, platform_cluster_id: 'allocation', cluster_number: 1, worker_number: Number(id.at(-1)), state: 'ONLINE', tmuxEvents: true });
  provider.bridge.nodes = async () => ({ cluster_id: 'cluster', connect_timeout_ms: 180000, nodes: [node('node1'), node('node2'), node('node3')] });
  const snapshot = (cluster, node) => {
    const panes = ['%1', '%2'].map((id, index) => ({
      id, index, active: index === 0, directory: '/work', serverPid: 123,
      target: Buffer.from(JSON.stringify({ server_pid: 123, node_id: node, session_id: '$1', window_id: '@1', pane_id: id })).toString('base64url'),
    }));
    return { cluster_id: cluster, node_id: node, server_generation: 'server', tmux_version: 'tmux 3.3a',
      sessions: (node === 'node3' && !created) || (node === 'node1' && deleted) ? [] : [{ id: '$1', name: node === 'node1' ? renamed : 'session', directory: '/work',
        windows: [{ id: '@1', index: 0, active: true, name: 'window', panes }] }] };
  };
  const inventory = async (cluster, node) => { listings++; return snapshot(cluster, node); };
  provider.bridge.inventory = inventory;
  const subscriptions = new Map();
  const revisions = new Map();
  const push = node => {
    const revision = (revisions.get(node) || 0) + 1;
    revisions.set(node, revision);
    subscriptions.get(node).onValue({ ...snapshot('cluster', node), source: 'arc-events', publisherId: 'publisher-' + node, revision });
  };
  provider.bridge.subscribe = (_cluster, node, _timeout, onValue, onError) => {
    const reader = { closed: false, onValue, onError, dispose() { this.closed = true; } };
    subscriptions.set(node, reader);
    queueMicrotask(() => { if (!reader.closed) push(node); });
    return reader;
  };
  provider.bridge.stopReaders = () => { for (const reader of subscriptions.values()) reader.dispose(); };
  provider.bridge.mutateSession = async (action, target, timeout, name) => {
    const decoded = JSON.parse(Buffer.from(target, 'base64url').toString());
    mutations.push([action, decoded.node_id, decoded.session_id, name]);
    if (action === 'rename') renamed = name;
    else deleted = true;
    push(decoded.node_id);
  };
  const settle = async () => {
    if (provider.listing) await provider.listing;
    await Promise.all([...provider.inventoryLoads.values()]);
  };
  try {
    provider.setVisible(true);
    const roots = await provider.getChildren();
    assert.equal(roots[0].directory, '/local');
    assert.equal(listings, 0);
    assert.match((await provider.getChildren(roots[1]))[0].message, /同步/);
    await settle();
    const machines = await provider.getChildren(roots[1]);
    assert.equal(machines.length, 2, 'empty machine is hidden');
    assert.equal(provider.getTreeItem(machines[0]).label, '机器1-1');
    const targets = [];
    for (const machine of machines) {
      const [directory] = await provider.getChildren(machine);
      assert.equal(directory.directory, '/work');
      const [session] = await provider.getChildren(directory);
      assert.equal(provider.getTreeItem(session).collapsibleState, 0);
      assert.deepEqual(await provider.getChildren(session), []);
      targets.push(session);
      await provider.getChildren(machine);
    }
    assert.equal(listings, 0, 'discovery/expansion uses pushed state, never an inventory scan');
    assert.notEqual(provider.getTreeItem(targets[0]).id, provider.getTreeItem(targets[1]).id);
    const attach = commands.get('tmux-integrated.remoteAttach');
    await Promise.all([attach(targets[0]), attach(targets[0])]);
    await commands.get('tmux-integrated.remoteChoosePane')(targets[0]);
    await attach(targets[1]);
    assert.equal(terminals.length, 3);
    for (const terminal of terminals) await terminal.creationOptions.pty.open(undefined);
    for (const client of clients) {
      assert.equal(client.commands.some(command => /set-environment|rename-|kill-|set-option/.test(command)), false);
    }
    const first = terminals[0];
    vscode.window.activeTerminal = first;
    assert.equal(await provider.reconnectActive(), true);
    assert.equal(clients[0].connected, false);
    assert.equal(terminals.length, 4);
    terminals[1].dispose();
    assert.equal(clients[1].connected, false);
    assert.equal(clients[2].connected, true, 'other machine stays attached');
    renameInput = undefined;
    await commands.get('tmux-integrated.remoteRename')(targets[0]);
    assert.equal(mutations.length, 0, 'cancelled rename sends no mutation');
    renameInput = 'renamed';
    await commands.get('tmux-integrated.remoteRename')(targets[0]);
    assert.deepEqual(mutations[0], ['rename', 'node1', '$1', 'renamed']);
    assert.match(terminals[3].creationOptions.pty.getInitialTabName(), /renamed/);
    const [renamedDirectory] = await provider.getChildren(machines[0]);
    assert.equal((await provider.getChildren(renamedDirectory))[0].session.name, 'renamed');
    deleteChoice = undefined;
    await commands.get('tmux-integrated.remoteDelete')(targets[0]);
    assert.equal(mutations.length, 1, 'cancelled delete sends no mutation');
    assert.match(warningText, /全部 1 个窗口.*进程都会终止/);
    deleteChoice = 'Delete';
    await commands.get('tmux-integrated.remoteDelete')(targets[0]);
    assert.deepEqual(mutations[1].slice(0, 3), ['delete', 'node1', '$1']);
    assert.equal(clients[3].connected, false);
    assert.equal(clients[2].connected, true, 'delete does not close same-numbered session on another machine');
    assert.equal((await provider.getChildren(roots[1])).filter(n => n.kind === 'remoteMachine').length, 1);
    deleted = false;
    await provider.updateInventory(machines[0]);
    const beforeEvent = listings;
    clients[2].emit('window-renamed');
    await settle();
    assert.equal(listings, beforeEvent, 'terminal events do not trigger an inventory scan');
    subscriptions.get('node1').onError(new Error('SSH unavailable'));
    assert.match(provider.getTreeItem(machines[0]).description, /保留上次/);
    assert.equal((await provider.getChildren())[0].directory, '/local');
    provider.bridge.inventory = inventory;
    let redraws = 0;
    provider.onDidChangeTreeData(() => redraws++);
    created = true;
    t.mock.timers.tick(3000);
    await settle();
    assert.equal(listings, beforeEvent, 'membership timer does not scan tmux');
    assert.equal(redraws, 0, 'unchanged membership does not redraw the tree');
    assert.equal((await provider.getChildren(roots[1])).filter(n => n.kind === 'remoteMachine').length, 2);
    push('node3');
    assert.equal((await provider.getChildren(roots[1])).filter(n => n.kind === 'remoteMachine').length, 3,
      'first session appears from a push without advancing any timer');
    provider.setVisible(false);
    const beforeHidden = listings;
    t.mock.timers.tick(6000);
    await settle();
    assert.equal(listings, beforeHidden, 'no polling while sidebar is hidden');
    let release, queries = 0;
    provider.bridge.inventory = (cluster, node) => {
      if (node !== 'node1') return inventory(cluster, node);
      queries++;
      return new Promise(resolve => { release = resolve; });
    };
    const pending = provider.updateInventory(machines[0]);
    const repeated = provider.updateInventory(machines[0]);
    assert.equal(queries, 1, 'refresh does not fan out SSH while a query is in flight');
    assert.equal((await provider.getChildren(machines[0]))[0].directory, '/work', 'render does not wait for slow SSH');
    release({ sessions: [] });
    await Promise.all([pending, repeated]);
    assert.deepEqual(errors, []);
  } finally {
    provider.dispose();
    for (const terminal of terminals) terminal.creationOptions.pty.close();
  }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function attachmentFixture(t) {
  const localChange = new Emitter();
  const provider = new ArnoldTreeProvider({
    onDidChangeTreeData: localChange.event, refresh() {}, setVisible() {}, setEventDriven() {},
  }, () => {});
  const machine = { kind: 'remoteMachine', cluster: 'cluster', timeout: 180000,
    node: { node_id: 'node1', hostname: 'host1', cluster_number: 1, worker_number: 1 } };
  const target = { kind: 'remoteSession', machine,
    inventory: { server_generation: 'server', tmux_version: 'tmux 3.3a' },
    session: { id: '$1', name: 'session', directory: '/work', windows: [{
      id: '@1', index: 0, active: true, name: 'window', panes: [{
        id: '%1', index: 0, active: true, directory: '/work', serverPid: 123,
        target: Buffer.from(JSON.stringify({ server_pid: 123, session_id: '$1', window_id: '@1', pane_id: '%1' })).toString('base64url'),
      }],
    }] },
  };
  t.after(() => { provider.dispose(); vscode.window.activeTerminal = undefined; });
  return { provider, target, attach: commands.get('tmux-integrated.remoteAttach') };
}

test('click shows a terminal before delayed SSH, reuses it, and blocks input until identity is checked', async t => {
  const ssh = deferred(), identity = deferred();
  const connect = Client.prototype.connect;
  const sendCommand = Client.prototype.sendCommand;
  t.mock.method(Client.prototype, 'connect', async function(options) {
    await ssh.promise;
    return connect.call(this, options);
  });
  t.mock.method(Client.prototype, 'sendCommand', async function(command) {
    if (command.startsWith('display-message')) await identity.promise;
    return sendCommand.call(this, command);
  });
  const { target, attach } = attachmentFixture(t);
  const before = terminals.length;
  await attach(target);
  const terminal = terminals.at(-1), pty = terminal.creationOptions.pty, client = clients.at(-1);
  vscode.window.activeTerminal = terminal;
  active.fire(terminal);
  assert.equal(terminals.length, before + 1);
  assert.equal(terminal.shown, 1, 'terminal is visible even before its PTY has opened');
  const output = [];
  pty.onDidWrite(text => output.push(text));
  const opening = pty.open({ columns: 80, rows: 24 });
  assert.match(output.join(''), /正在连接.*关闭此终端可取消/s);
  assert.match(output.join(''), /180 秒/);
  pty.handleInput('must not reach shell');
  assert.deepEqual(client.commands, []);
  await attach(target);
  assert.equal(terminals.length, before + 1, 'pending click shares the same terminal');
  assert.equal(terminal.shown, 2);
  ssh.resolve();
  await new Promise(resolve => setImmediate(resolve));
  pty.handleInput('still unverified');
  assert.deepEqual(client.commands, []);
  const sizes = [];
  t.mock.method(client, 'resizeWindowForClient', async (cols, rows) => sizes.push([cols, rows]));
  pty.setDimensions({ columns: 110, rows: 35 });
  identity.resolve();
  await opening;
  assert.equal(pty.getAttachedTmuxWindowId(), '@1');
  assert.deepEqual(sizes[0], [110, 35], 'latest dimensions survive the SSH wait');
  assert.match(output.join(''), /existing output/);
  assert.ok(client.commands.includes('select-window -t @1'), 'focus received before SSH is applied when ready');
  pty.handleInput('pwd\r');
  assert.ok(client.commands.some(command => command.startsWith('send-keys')));
});

test('failed SSH stays visible with diagnostics and the next click can retry', async t => {
  const connect = Client.prototype.connect;
  let attempts = 0;
  t.mock.method(Client.prototype, 'connect', async function(options) {
    if (++attempts === 1) throw new Error('SSH helper exited with code 255');
    return connect.call(this, options);
  });
  const { provider, target, attach } = attachmentFixture(t);
  const beforeErrors = errors.length;
  await attach(target);
  const terminal = terminals.at(-1), pty = terminal.creationOptions.pty;
  const output = [], exits = [];
  pty.onDidWrite(text => output.push(text));
  pty.onDidClose(code => exits.push(code));
  await pty.open(undefined);
  assert.match(output.join(''), /连接失败.*255/s);
  assert.match(output.join(''), /重新点击侧栏/);
  assert.deepEqual(exits, [], 'failed startup does not immediately erase the diagnostic terminal');
  assert.equal(errors.length, beforeErrors + 1);
  assert.equal(provider.clients.size, 0, 'failed control process is released');
  const count = terminals.length;
  await attach(target);
  assert.equal(terminals.length, count + 1);
  await terminals.at(-1).creationOptions.pty.open(undefined);
  assert.equal(clients.at(-1).connected, true);
});

for (const action of ['close', 'dispose', 'reconnect']) {
  test(`${action} during SSH cancels startup and ignores late handshake completion`, async t => {
    const ssh = deferred();
    const connect = Client.prototype.connect;
    t.mock.method(Client.prototype, 'connect', async function(options) {
      await ssh.promise;
      return connect.call(this, options);
    });
    const { provider, target, attach } = attachmentFixture(t);
    const beforeErrors = errors.length;
    await attach(target);
    const terminal = terminals.at(-1), pty = terminal.creationOptions.pty, client = clients.at(-1);
    const stop = t.mock.method(client, 'disconnect');
    const opening = pty.open(undefined);
    if (action === 'close') terminal.dispose();
    else if (action === 'dispose') provider.dispose();
    else {
      vscode.window.activeTerminal = terminal;
      assert.equal(await provider.reconnectActive(), true);
      assert.notEqual(terminals.at(-1), terminal);
    }
    assert.ok(stop.mock.callCount() > 0, 'cancellation stops the SSH helper before it completes');
    ssh.resolve();
    await opening;
    assert.equal(client.connected, false);
    assert.equal(pty.getAttachedTmuxWindowId(), null);
    assert.deepEqual(client.commands, [], 'a cancelled handshake never validates or attaches a pane');
    assert.equal(errors.length, beforeErrors, 'intentional cancellation has no error popup');
    if (action === 'close') {
      const count = terminals.length;
      await attach(target);
      assert.equal(terminals.length, count + 1, 'cancelled attachment can be reopened');
    }
  });
}

test('identity mismatch is reported in the visible terminal without attaching or forwarding input', async t => {
  t.mock.method(Client.prototype, 'sendCommand', async () => ['999 $1 @1 %1']);
  const { target, attach } = attachmentFixture(t);
  await attach(target);
  const pty = terminals.at(-1).creationOptions.pty;
  const output = [];
  pty.onDidWrite(text => output.push(text));
  await pty.open(undefined);
  pty.handleInput('pwd\r');
  assert.equal(pty.getAttachedTmuxWindowId(), null);
  assert.equal(clients.at(-1).connected, false);
  assert.match(output.join(''), /target changed/);
});
