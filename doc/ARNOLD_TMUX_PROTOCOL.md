# Arnold tmux bridge v1

The extension runs in the debugging machine's VS Code workspace extension host.
The shared Arnold checkout implements discovery and SSH. The plugin never reads
`ssh/auth.local.json`, ARC tokens, certificates or private runtime files.

## Entry points

The executable entry is `bash <arnoldRoot>/node/agent.sh --json tmux ...`.
This honors the existing `ARNOLD_AGENT_CONFIG` / `ARNOLD_AGENT_PYTHON` overrides;
otherwise the checkout resolves its configuration and interpreter as before.
`arc tmux ...` is the equivalent interactive-shell command.

| Arguments after `tmux` | Output |
|---|---|
| `nodes` | JSON online node view |
| `list --cluster-id <stable ID> --node-id <full stable ID>` | JSON tmux inventory |
| `connect --target <opaque token>` | Bidirectional raw tmux control stream |
| `observe-nodes` | Reusable JSON-lines node reader |
| `observe --cluster-id <stable ID> --node-id <full stable ID>` | Reusable SSH JSON-lines inventory reader |
| `rename --target <opaque token> --name <name>` | One-shot session rename receipt |
| `delete --target <opaque token>` | One-shot session deletion receipt |
| `subscribe --cluster-id <stable ID> --node-id <full stable ID>` | Unsolicited ARC snapshot stream |
| `watch-local` | Unsolicited snapshot stream for the editor host's default tmux server |

Every JSON response has `protocol: "arnold-tmux"` and `protocol_version: 1`.
Diagnostics go to stderr; one-shot errors return a nonzero exit code. The `nodes` response
includes the ARC `startup_timeout_s` as `connect_timeout_ms`; this bounds remote
listing/connection establishment, not the lifetime of an attached terminal.
Local tmux inspection commands use ARC `request_timeout_s`.

Reusable readers accept `list\n` on stdin and return exactly one JSON object
followed by LF, flushing each response. They keep the Python/SSH process alive
between requests, including when there is no tmux server. Query errors return
the protocol envelope with `error` so a later request can recover; setup errors
exit nonzero. EOF closes the reader. The establishment deadline is checked when
opening SSH; ongoing inventory reads recheck node identity without expiring the
reader. There is no autonomous remote polling or installed daemon.

Node responses contain `cluster_id`, `snapshot`, `connect_timeout_ms`, and
`nodes[]` with `node_id`, `hostname`, `platform_cluster_id`, `cluster_number`,
`worker_number`, `state`, `tmux_events` (Agent capability) and optional
`tmux_snapshot` (shared initial state). Numbers are display labels only. No GPU/command
history or credentials are exported.

Inventory responses contain `cluster_id`, `node_id`, `tmux_version`,
`server_generation`, and `sessions[]`:

```text
session: id, name, directory, windows[]
window:  id, index, name, active, panes[]
pane:    id, index, active, directory, target
```

No running tmux server is a successful empty inventory. Missing tmux, stale
mapping and SSH errors are failures, never an empty successful inventory.
The additive `directory` and window `active` fields flatten the editor tree.
Directory grouping matches the local sidebar: managed creation directory when
present, otherwise the active window/pane's cwd, falling back to session_path.
Metadata is collected with one escaped `list-panes` call plus a server identity
query, rather than spawning tmux separately for every field. Escaping preserves
backslashes, tabs, newlines, carriage returns and Unicode.

## Identity and transport

`target` is a base64url JSON locator, not an authentication token or command.
It binds the ARC cluster/node, hostname, boot ID, socket, server generation/PID,
session ID, window ID and pane ID. Server generation hashes the process start
identity, boot, socket path/inode and owner. The plugin uses that identity tuple
for caches and terminal keys; `$1/@1/%1` on two machines cannot collide.

Before SSH, Arnold re-resolves the full node ID through a fresh ARC view.
The remote helper verifies registered cluster/node/hostname and boot identity.
It then verifies the tmux server and exact session/window/pane membership before
executing `tmux -S <socket> -C attach-session -E -t <session>`. The plugin checks
the server PID and object IDs again through the connected control channel before
enabling keyboard input. The terminal opens immediately, before SSH, and shows
connection progress. A pending tab is reused on repeated clicks; closing it
terminates its owned control process. Failed connection diagnostics stay in the
tab, and another click or Reconnect starts a fresh attempt. The plugin preserves
ARC's `connect_timeout_ms` instead of introducing another timeout.

SSH uses the existing `ssh_transport.connection` with `-T`. The plugin's pipe
adapter converts the control parser's trailing CR to LF and keeps stderr out
of the control stream. No remote PTY or local `node-pty` is required.
The `-E` flag prevents tmux's `update-environment` from importing SSH variables.
Opening/closing a remote tab does not rename or delete its session, or forward
the local VS Code environment.

Explicit Rename/Delete context actions first read the current session from the
same server generation. Rename uses the local session-name validation policy;
Delete requires a modal confirmation describing all affected windows/processes.
The remote operation validates node/boot/server/session identity, checks the
server PID again inside tmux's command queue, and executes once. Delete detaches
attached clients before killing the session, so `detach-on-destroy=off` cannot
move those clients into an unrelated session. Unattached sessions can also be
deleted. The receipt contains `cluster_id`, `node_id`, `session_id`, `action`
and `applied: true`. Missing, malformed, or mismatched receipts are reported as
uncertain and never trigger automatic mutation retries; refresh to reconcile.

Mutation processes are separate from discovery readers. Hiding the sidebar
stops discovery but lets an already-confirmed operation finish. A full extension
shutdown may interrupt receipt delivery, so its outcome may need reconciliation.

Session/window/pane names are display data, never shell command fragments.
Protocol IDs are validated before constructing tmux control commands.
SSH command arguments are quoted by the existing Python transport.
Closing a tab or disposing the extension terminates only the connection process
group and detaches the tmux client; running pane processes remain.

## Refresh and compatibility

Local and remote **tmux** discovery are event-driven when ARC event monitoring
is available. Each real ARC Agent with shared control starts one independent
publisher thread; simulation nodes skip it. Global and existing session-local
hook arrays are extended without replacing user commands. Shutdown removes only
this publisher's hooks. Local inotify watches the default tmux socket directory,
including discovery of a new server after the last session/server disappeared.
An empty server with `exit-empty=off` receives hooks before its first session.
Linux socket peer credentials verify server identity without attaching a tmux
client or creating a session.

On a change, ARC collects metadata, atomically saves
`<state_dir>/.agent/control/nodes/<node_id>/tmux.json`, then broadcasts the same
full JSON snapshot. Frames add `source: "arc-events"`, `boot_id`, `agent_session`,
`publisher_id`, monotonic `revision` and `updated_at`. Shared snapshots are
accepted only for the current node/boot/Agent identity. Older revisions from the
same publisher cannot overwrite newer ones. Recovering subscribers always get a
full snapshot; intermediate revisions can coalesce under backpressure.

`subscribe` takes no stdin requests. Its existing SSH transport relays a private
local IPC subscription. IPC is under `/tmp/arc-tmux-<uid>/`, mode 700, with a
mode-600 socket derived from the cluster/node IDs. Subscriber count follows the
existing `node.rpc_workers` bound. EOF releases the subscription. The stream
checks the ARC cluster/node/boot/Agent identity before forwarding each frame.
No TCP listener, shared private credential or tmux control attachment is added.

`watch-local` runs the same hook/inotify publisher on the editor host, with a
unique observer identity and a temporary local snapshot directory. It does not
register a machine or overwrite a remote node snapshot. The first event disables
the local sidebar's periodic inventory scan; later events trigger a local
refresh. EOF or termination removes the observer's hooks and temporary state,
leaving tmux sessions running. If ARC is unavailable, the subscription fails,
or the editor inherits a custom tmux socket, local refresh uses the existing
compatibility timer until event monitoring is available.

The visible sidebar's 3-second timer now handles only node membership and
subscription recovery when event monitoring is healthy; it does not scan tmux
inventories or redraw an unchanged remote membership list. Membership still uses
ARC heartbeats and leases. Initial state may come from the shared snapshot.
Hidden sidebars close discovery/subscription processes, while interactive
terminals stay alive. Normal ARC publication has no polling timer; transient
publisher errors retry using ARC's existing `timing.tick_s`. Shell-only `cd`
does not emit a tmux hook, so cwd metadata updates with the next tmux event.

Tree reads return cached data without waiting for SSH. Results arrive per node;
a slow node cannot block the others. The tree is remote root, machines with
sessions (labelled 机器<cluster>-<worker>), directories, then session leaves.
Empty machines remain subscribed so their first session can appear. Failures
retain prior data with a stale annotation; only a successful empty response
hides a previously populated machine. A session opens its active pane; other
windows/panes remain available in a context-menu picker. Repeated attachment
shares the in-flight operation and focuses the existing tab when its channel
is healthy. Reconnect never replays input.

Local sidebar clicks create and show the terminal before session lookup and
connection establishment. The tab displays connection progress while this work
continues, and repeated clicks focus the pending tab. Closing it cancels pending
attachment, including when session lookup has not completed.

Both local and remote attachments restore history and screen state in one
command batch. Capture responses preserve empty rows, percent-prefixed text and
ANSI terminators. The snapshot is applied synchronously at the final response
boundary before newer pane output is forwarded. Replay starts from reset
attributes, preserves the full captured row count, and restores the cursor,
scroll region and application keyboard modes. Closing during capture cancels
the pending replay.

This upgrade needs a controlled `arc reload` of formal nodes to load
`tmux-events-v1`, followed by the new VSIX. Old Agents produce an upgrade message,
not a silent periodic-inventory fallback. Node control/mTLS APIs and task
scheduling are unchanged; publisher failures do not stop the scheduler.
Protocol major-version mismatches fail explicitly. Version 1 supports the
configured SSH `run_as` user's default socket and individual panes; additional
users/sockets or native split rendering require a separate extension.
Nodes already running `tmux-events-v1` do not need another reload for the
`watch-local` and immediate local-terminal changes: the local helper loads shared
source at startup, and the editor needs the rebuilt VSIX and a window reload.
