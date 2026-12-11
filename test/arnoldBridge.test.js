const assert = require('node:assert/strict');
const test = require('node:test');
const { parseInventory, parseNodes, remotePaneKey } = require('../out/arnoldBridge');
const base = { protocol: 'arnold-tmux', protocol_version: 1 };

test('node snapshots reject unsupported versions and duplicate stable identities', () => {
  const node = { node_id: 'stable', hostname: 'host', platform_cluster_id: 'allocation', cluster_number: 1, worker_number: 1, state: 'ONLINE' };
  const result = { ...base, cluster_id: 'cluster', connect_timeout_ms: 180000, nodes: [node] };
  assert.equal(parseNodes(result).nodes[0].node_id, 'stable');
  assert.throws(() => parseNodes({ ...result, protocol_version: 2 }), /Unsupported/);
  assert.throws(() => parseNodes({ ...result, nodes: [node, node] }), /Duplicate/);
});

test('pane tokens are bound to their node, server, session and window', () => {
  const target = { ...base, cluster_id: 'cluster', node_id: 'node', server_generation: 'generation', server_pid: 123,
    session_id: '$1', window_id: '@1', pane_id: '%1' };
  const pane = { id: '%1', index: 0, directory: '/path with space', active: true,
    target: Buffer.from(JSON.stringify(target)).toString('base64url') };
  const inventory = { ...base, cluster_id: 'cluster', node_id: 'node', server_generation: 'generation', tmux_version: 'tmux 3.3a',
    sessions: [{ id: '$1', name: 'session', windows: [{ id: '@1', index: 0, name: 'window', panes: [pane] }] }] };
  assert.equal(parseInventory(inventory, 'cluster', 'node').sessions[0].windows[0].panes[0].directory, pane.directory);
  assert.throws(() => parseInventory(inventory, 'cluster', 'other-node'), /identity mismatch/);
  const wrong = structuredClone(inventory);
  wrong.sessions[0].windows[0].id = '@2';
  assert.throws(() => parseInventory(wrong, 'cluster', 'node'), /identity mismatch/);
});

test('remote keys isolate same-numbered panes across machines and tmux restarts', () => {
  const key = remotePaneKey('/shared', 'cluster', 'node1', 'server1', '$1', '@1', '%1');
  for (const args of [
    ['/shared', 'cluster', 'node2', 'server1', '$1', '@1', '%1'],
    ['/shared', 'cluster', 'node1', 'server2', '$1', '@1', '%1'],
    ['/shared', 'cluster', 'node1', 'server1', '$1', '@1', '%2'],
  ]) assert.notEqual(remotePaneKey(...args), key);
});
