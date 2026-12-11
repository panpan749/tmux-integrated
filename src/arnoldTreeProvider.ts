import * as vscode from 'vscode';
import * as path from 'path';
import { ArnoldBridge, ArnoldInventory, ArnoldNode, ArnoldPane, ArnoldSession, ArnoldWindow, JsonPushReader, remotePaneKey } from './arnoldBridge';
import { TmuxTreeNode, TmuxTreeProvider, TREE_REFRESH_INTERVAL_MS } from './tmuxTreeProvider';
import { TmuxControlClient } from './tmuxControlClient';
import { RemoteTmuxTerminal } from './remoteTmuxTerminal';
import { validateSessionName } from './tmuxWindowStore';

type Root = { kind: 'remoteRoot' };
type Machine = { kind: 'remoteMachine'; node: ArnoldNode; cluster: string; timeout: number;
    inventory?: ArnoldInventory; error?: string };
type Directory = { kind: 'remoteDirectory'; machine: Machine; directory: string; sessions: Session[] };
type Session = { kind: 'remoteSession'; machine: Machine; inventory: ArnoldInventory; session: ArnoldSession };
type Window = { kind: 'remoteWindow'; parent: Session; window: ArnoldWindow };
type Pane = { kind: 'remotePane'; parent: Window; pane: ArnoldPane };
type Message = { kind: 'remoteMessage'; message: string };
type RemoteNode = Root | Machine | Directory | Session | Message;
type TreeNode = TmuxTreeNode | RemoteNode;
type Entry = { terminal: vscode.Terminal; client: TmuxControlClient; pty: RemoteTmuxTerminal; target: Pane };

/** Cached tree rendering never waits for SSH. Readers refresh while the sidebar is visible. */
export class ArnoldTreeProvider implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<TreeNode | undefined>();
    readonly onDidChangeTreeData = this.changed.event;
    private readonly root: Root = { kind: 'remoteRoot' };
    private bridge: ArnoldBridge | undefined;
    private listing: Promise<void> | undefined;
    private readonly machines = new Map<string, Machine>();
    private readonly inventoryLoads = new Map<string, Promise<void>>();
    private readonly subscriptionsByNode = new Map<string, JsonPushReader>();
    private localSubscription: JsonPushReader | undefined;
    private membership = '';
    private timer: ReturnType<typeof setInterval> | undefined;
    private visible = false;
    private started = false;
    private discovered = false;
    private epoch = 0;
    private discoveryError: string | undefined;
    private readonly entries = new Map<string, Entry>();
    private readonly connecting = new Map<string, Promise<void>>();
    private readonly sessionOperations = new Set<string>();
    private readonly clients = new Set<TmuxControlClient>();
    private readonly subscriptions: vscode.Disposable[] = [];
    private disposed = false;

    constructor(private readonly local: TmuxTreeProvider, private readonly log: (message: string) => void) {
        this.configure();
        const guarded = (action: (target: Session | Pane) => Promise<void>) => async (target?: Session | Pane) => {
            if (!target) { return; }
            try { await action(target); }
            catch (error) { log(String(error)); void vscode.window.showErrorMessage(`Remote tmux: ${error}`); }
        };
        this.subscriptions.push(
            local.onDidChangeTreeData(node => this.changed.fire(node)),
            vscode.commands.registerCommand('tmux-integrated.remoteAttach', guarded(target => this.attach(this.paneTarget(target)))),
            vscode.commands.registerCommand('tmux-integrated.remoteReconnect', guarded(target => this.attach(this.paneTarget(target), true))),
            vscode.commands.registerCommand('tmux-integrated.remoteRename', guarded(target => this.changeSession(target, 'rename'))),
            vscode.commands.registerCommand('tmux-integrated.remoteDelete', guarded(target => this.changeSession(target, 'delete'))),
            vscode.commands.registerCommand('tmux-integrated.remoteChoosePane', guarded(async target => {
                const session = target.kind === 'remoteSession' ? target : target.parent.parent;
                const items = session.session.windows.flatMap(window => window.panes.map(pane => ({
                    label: `${window.index}: ${window.name} · pane ${pane.index}`,
                    description: pane.directory,
                    target: { kind: 'remotePane' as const, parent: { kind: 'remoteWindow' as const, parent: session, window }, pane },
                })));
                const selected = await vscode.window.showQuickPick(items, { placeHolder: '选择窗口或 pane' });
                if (selected) { await this.attach(selected.target); }
            })),
            vscode.window.onDidCloseTerminal(terminal => {
                for (const [key, entry] of this.entries) {
                    if (entry.terminal === terminal) {
                        this.entries.delete(key); this.clients.delete(entry.client); entry.client.disconnect();
                    }
                }
            }),
            vscode.window.onDidChangeActiveTerminal(terminal => {
                const entry = [...this.entries.values()].find(e => e.terminal === terminal);
                if (entry) { void entry.pty.selectWindow().catch(error => log(String(error))); }
            }),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration('tmux-integrated.arnoldRoot')) {
                    this.closeConnections(); this.configure(); this.refresh();
                }
            }),
        );
    }

    private configure(): void {
        this.epoch++;
        this.bridge?.dispose();
        this.localSubscription = undefined;
        this.local.setEventDriven(false);
        this.membership = '';
        this.inventoryLoads.clear();
        this.subscriptionsByNode.clear();
        this.machines.clear();
        this.listing = undefined;
        this.discovered = false;
        this.discoveryError = undefined;
        const root = vscode.workspace.getConfiguration('tmux-integrated').get<string>('arnoldRoot', '').trim();
        this.bridge = root ? new ArnoldBridge(root) : undefined;
    }
    refresh(): void {
        this.local.refresh();
        for (const subscription of this.subscriptionsByNode.values()) { subscription.dispose(); }
        this.subscriptionsByNode.clear();
        if (this.started) { void this.scan(); }
        this.changed.fire(undefined);
    }
    setVisible(visible: boolean): void {
        this.local.setVisible(visible);
        this.visible = visible;
        clearInterval(this.timer);
        this.timer = undefined;
        if (visible) {
            this.watchLocal();
            if (this.started) { void this.scan(); }
            // Membership/reconnection only. Tmux changes arrive as unsolicited ARC events.
            this.timer = setInterval(() => {
                this.watchLocal();
                if (this.started) { void this.scan(); }
            }, TREE_REFRESH_INTERVAL_MS);
        } else {
            this.epoch++;
            this.listing = undefined;
            this.inventoryLoads.clear();
            this.bridge?.stopReaders();
            this.localSubscription = undefined;
            this.local.setEventDriven(false);
            this.subscriptionsByNode.clear();
        }
    }

    private watchLocal(): void {
        const bridge = this.bridge;
        if (!bridge || this.disposed || !this.visible || this.localSubscription && !this.localSubscription.closed) { return; }
        const epoch = this.epoch;
        this.localSubscription = bridge.subscribeLocal(() => {
            if (this.disposed || this.bridge !== bridge || this.epoch !== epoch) { return; }
            this.local.setEventDriven(true);
            this.local.refresh();
        }, error => {
            if (this.disposed || this.bridge !== bridge || this.epoch !== epoch) { return; }
            this.local.setEventDriven(false);
            this.log(`Local tmux events: ${error}`);
        });
    }

    private scan(): Promise<void> {
        if (this.listing) { return this.listing; }
        const bridge = this.bridge;
        if (!bridge || this.disposed) { return Promise.resolve(); }
        const epoch = this.epoch;
        const operation = (async () => {
            try {
                const data = await bridge.nodes();
                if (epoch !== this.epoch || this.disposed) { return; }
                const membership = JSON.stringify([data.cluster_id, data.nodes.map(node => [
                    node.node_id, node.hostname, node.cluster_number, node.worker_number, node.state, node.tmuxEvents,
                ])]);
                const membershipChanged = !this.discovered || !!this.discoveryError || membership !== this.membership;
                this.membership = membership;
                this.discovered = true;
                this.discoveryError = undefined;
                const wanted = new Set(data.nodes.map(node => JSON.stringify([data.cluster_id, node.node_id])));
                for (const key of this.machines.keys()) {
                    if (!wanted.has(key)) {
                        this.machines.delete(key);
                        this.subscriptionsByNode.get(key)?.dispose();
                        this.subscriptionsByNode.delete(key);
                    }
                }
                bridge.retainNodes(data.cluster_id, data.nodes.map(node => node.node_id));
                for (const node of data.nodes) {
                    const key = JSON.stringify([data.cluster_id, node.node_id]);
                    const machine = this.machines.get(key) ?? { kind: 'remoteMachine' as const, node,
                        cluster: data.cluster_id, timeout: data.connect_timeout_ms };
                    machine.node = node;
                    machine.timeout = data.connect_timeout_ms;
                    this.machines.set(key, machine);
                    if (!node.tmuxEvents) {
                        machine.error = '此节点需要执行 arc reload，启用实时 tmux 发布';
                        continue;
                    }
                    if (!machine.inventory && node.snapshot) { this.applyInventory(machine, node.snapshot); }
                    this.subscribe(machine);
                }
                if (membershipChanged) { this.changed.fire(this.root); }
            } catch (error) {
                if (epoch !== this.epoch || this.disposed) { return; }
                this.discoveryError = String(error);
                this.log(`Arnold discovery: ${error}`);
                this.changed.fire(this.root);
            }
        })();
        this.listing = operation;
        void operation.finally(() => { if (this.listing === operation) { this.listing = undefined; } });
        return operation;
    }

    private updateInventory(machine: Machine): Promise<void> {
        const key = JSON.stringify([machine.cluster, machine.node.node_id]);
        const pending = this.inventoryLoads.get(key);
        if (pending) { return pending; }
        const bridge = this.bridge;
        if (!bridge || this.disposed) { return Promise.resolve(); }
        const epoch = this.epoch;
        const operation = (async () => {
            try {
                const inventory = await bridge.inventory(machine.cluster, machine.node.node_id, machine.timeout);
                if (epoch !== this.epoch || this.machines.get(key) !== machine || this.disposed) { return; }
                this.applyInventory(machine, inventory);
            } catch (error) {
                if (epoch !== this.epoch || this.disposed) { return; }
                machine.error = String(error);
                this.log(`Arnold ${machine.node.node_id}: ${error}`);
                this.changed.fire(this.root);
            }
        })();
        this.inventoryLoads.set(key, operation);
        void operation.finally(() => {
            if (this.inventoryLoads.get(key) === operation) {
                this.inventoryLoads.delete(key);
                if (!this.inventoryLoads.size) { this.changed.fire(this.root); }
            }
        });
        return operation;
    }

    private applyInventory(machine: Machine, inventory: ArnoldInventory): void {
        const previous = machine.inventory;
        if (inventory.publisherId && inventory.publisherId === previous?.publisherId
            && inventory.revision !== undefined && previous.revision !== undefined
            && inventory.revision < previous.revision) { return; }
        const changed = machine.error || JSON.stringify(previous) !== JSON.stringify(inventory);
        machine.inventory = inventory;
        machine.error = undefined;
        this.syncTitles(machine, inventory);
        if (changed) { this.changed.fire(this.root); }
    }

    private subscribe(machine: Machine): void {
        const key = JSON.stringify([machine.cluster, machine.node.node_id]);
        const previous = this.subscriptionsByNode.get(key);
        if (previous && !previous.closed) { return; }
        const bridge = this.bridge;
        if (!bridge) { return; }
        const epoch = this.epoch;
        const subscription = bridge.subscribe(machine.cluster, machine.node.node_id, machine.timeout, inventory => {
            if (epoch !== this.epoch || this.disposed || this.machines.get(key) !== machine) { return; }
            this.applyInventory(machine, inventory);
        }, error => {
            if (epoch !== this.epoch || this.disposed) { return; }
            machine.error = String(error);
            this.log(`ARC tmux subscription: ${error}`);
            this.changed.fire(this.root);
        });
        this.subscriptionsByNode.set(key, subscription);
    }

    async getChildren(element?: TreeNode): Promise<TreeNode[]> {
        if (!element) {
            return [...await this.local.getChildren(), ...(this.bridge ? [this.root] : [])];
        }
        if (!('kind' in element)) { return this.local.getChildren(element); }
        if (!this.bridge) { return []; }
        switch (element.kind) {
            case 'remoteRoot': {
                if (!this.started) { this.started = true; void this.scan(); }
                const machines = [...this.machines.values()].filter(machine => machine.inventory?.sessions.length)
                    .sort((a, b) => a.node.cluster_number - b.node.cluster_number || a.node.worker_number - b.node.worker_number);
                const messages: Message[] = [];
                if (this.discoveryError) { messages.push({ kind: 'remoteMessage', message: `节点刷新失败：${this.discoveryError}` }); }
                for (const machine of this.machines.values()) {
                    if (machine.error && !machine.inventory?.sessions.length) {
                        messages.push({ kind: 'remoteMessage',
                            message: `${this.machineLabel(machine)} 查询失败：${machine.error}` });
                    }
                }
                if (!machines.length && !messages.length) {
                    messages.push({ kind: 'remoteMessage',
                        message: !this.discovered || [...this.machines.values()].some(machine => !machine.inventory && !machine.error)
                            ? '正在同步 tmux 会话…' : '没有远程 tmux 会话' });
                }
                return [...machines, ...messages];
            }
            case 'remoteMachine': {
                const groups = new Map<string, Directory>();
                const inventory = element.inventory;
                if (!inventory) { return []; }
                for (const session of inventory.sessions) {
                    const node: Session = { kind: 'remoteSession', machine: element, inventory, session };
                    const window = session.windows.find(window => window.active) ?? session.windows[0];
                    const pane = window?.panes.find(pane => pane.active) ?? window?.panes[0];
                    const directory = session.directory || pane?.directory || '目录未知';
                    const group = groups.get(directory) ?? { kind: 'remoteDirectory' as const, machine: element, directory, sessions: [] };
                    group.sessions.push(node);
                    groups.set(directory, group);
                }
                return [...groups.values()].sort((a, b) => a.directory.localeCompare(b.directory));
            }
            case 'remoteDirectory': return element.sessions.sort((a, b) => a.session.name.localeCompare(b.session.name));
            default: return [];
        }
    }

    getTreeItem(element: TreeNode): vscode.TreeItem {
        if (!('kind' in element)) { return this.local.getTreeItem(element); }
        const collapsed = vscode.TreeItemCollapsibleState.Collapsed;
        let item: vscode.TreeItem;
        switch (element.kind) {
            case 'remoteRoot':
                item = new vscode.TreeItem('远程集群', collapsed); item.id = 'arnold:root'; item.iconPath = new vscode.ThemeIcon('remote'); break;
            case 'remoteMachine':
                item = new vscode.TreeItem(this.machineLabel(element), collapsed);
                item.id = this.machineKey(element); item.description = element.error || this.discoveryError ? '刷新失败 · 保留上次结果' : element.node.hostname;
                item.tooltip = `${element.node.node_id}\n${element.error ?? this.discoveryError ?? element.node.hostname}`;
                item.iconPath = new vscode.ThemeIcon('server'); break;
            case 'remoteDirectory':
                item = new vscode.TreeItem(path.basename(element.directory) || element.directory, vscode.TreeItemCollapsibleState.Expanded);
                item.id = `${this.machineKey(element.machine)}:directory:${element.directory}`;
                item.description = element.directory; item.tooltip = element.directory;
                item.iconPath = new vscode.ThemeIcon('folder'); break;
            case 'remoteSession':
                item = new vscode.TreeItem(element.session.name, vscode.TreeItemCollapsibleState.None);
                item.id = `${this.machineKey(element.machine)}:${element.inventory.server_generation}:${element.session.id}`;
                item.description = element.session.id;
                item.contextValue = 'remoteTmuxTarget';
                item.command = { command: 'tmux-integrated.remoteAttach', title: 'Attach', arguments: [element] };
                item.iconPath = new vscode.ThemeIcon('terminal'); break;
            default:
                item = new vscode.TreeItem(element.message); item.tooltip = element.message;
                item.iconPath = new vscode.ThemeIcon('info');
        }
        return item;
    }

    private machineKey(machine: Machine): string { return `arnold:${machine.cluster}:${machine.node.node_id}`; }
    private machineLabel(machine: Machine): string { return `机器${machine.node.cluster_number}-${machine.node.worker_number}`; }
    private paneTarget(target: Session | Pane): Pane {
        if (target.kind === 'remotePane') { return target; }
        const window = target.session.windows.find(window => window.active) ?? target.session.windows[0];
        const pane = window?.panes.find(p => p.active) ?? window?.panes[0];
        if (!pane) { throw new Error('This window has no panes. Refresh the tree.'); }
        return { kind: 'remotePane', parent: { kind: 'remoteWindow', parent: target, window }, pane };
    }
    private terminalTitle(target: Pane): string {
        const { machine, session } = target.parent.parent;
        return `[${machine.node.cluster_number}/${machine.node.worker_number}] ${session.name}:${target.parent.window.name} · ${target.pane.id}`;
    }
    private syncTitles(machine: Machine, inventory: ArnoldInventory): void {
        for (const entry of this.entries.values()) {
            const previous = entry.target.parent.parent;
            if (previous.machine.cluster !== machine.cluster || previous.machine.node.node_id !== machine.node.node_id
                || previous.inventory.server_generation !== inventory.server_generation) { continue; }
            const session = inventory.sessions.find(session => session.id === previous.session.id);
            const window = session?.windows.find(window => window.id === entry.target.parent.window.id);
            const pane = window?.panes.find(pane => pane.id === entry.target.pane.id);
            if (!session || !window || !pane) { continue; }
            entry.target = { kind: 'remotePane',
                parent: { kind: 'remoteWindow', window, parent: { kind: 'remoteSession', machine, inventory, session } }, pane };
            entry.pty.updateRemoteTitle(this.terminalTitle(entry.target));
        }
    }
    private closeSession(target: Session): void {
        for (const [key, entry] of this.entries) {
            const current = entry.target.parent.parent;
            if (current.machine.cluster !== target.machine.cluster || current.machine.node.node_id !== target.machine.node.node_id
                || current.inventory.server_generation !== target.inventory.server_generation || current.session.id !== target.session.id) {
                continue;
            }
            this.entries.delete(key);
            this.clients.delete(entry.client);
            entry.pty.prepareForReconnect();
            entry.terminal.dispose();
            entry.client.disconnect();
        }
    }
    private async changeSession(target: Session | Pane, action: 'rename' | 'delete'): Promise<void> {
        const selected = target.kind === 'remoteSession' ? target : target.parent.parent;
        const bridge = this.bridge;
        if (!bridge || this.disposed) { return; }
        const { machine } = selected;
        const key = JSON.stringify([bridge.root, machine.cluster, machine.node.node_id,
            selected.inventory.server_generation, selected.session.id]);
        if (this.sessionOperations.has(key)) { return; }
        this.sessionOperations.add(key);
        try {
            // Confirm the named session from a fresh read, without retargeting
            // a stale tree item to a reused ID after a server restart.
            const inventory = await bridge.inventory(machine.cluster, machine.node.node_id, machine.timeout);
            const session = inventory.sessions.find(session => session.id === selected.session.id);
            if (!session || inventory.server_generation !== selected.inventory.server_generation) {
                throw new Error('远程会话已变化，请刷新后重试。');
            }
            const current: Session = { kind: 'remoteSession', machine, inventory, session };
            let name: string | undefined;
            if (action === 'rename') {
                name = await vscode.window.showInputBox({
                    prompt: `Rename ${this.machineLabel(machine)} / ${session.name}`,
                    value: session.name, validateInput: validateSessionName,
                });
                if (name === undefined || name === session.name) { return; }
                const error = validateSessionName(name);
                if (error) { throw new Error(error); }
            } else {
                const choice = await vscode.window.showWarningMessage(
                    `删除“${this.machineLabel(machine)} / ${session.name}”？此 tmux 会话的全部 ${session.windows.length} 个窗口及其中的进程都会终止，所有接入客户端都会断开。`,
                    { modal: true }, 'Delete',
                );
                if (choice !== 'Delete') { return; }
            }
            if (this.disposed || this.bridge !== bridge) { throw new Error('连接配置已变化，请刷新后重试。'); }
            await bridge.mutateSession(action, this.paneTarget(current).pane.target, machine.timeout, name);
            if (action === 'delete') { this.closeSession(current); }
            else {
                session.name = name!;
                this.syncTitles(machine, inventory);
            }
            // Wait out a poll begun before the mutation, then request a newer
            // inventory. Never redraw a pre-mutation response as the result.
            await this.inventoryLoads.get(JSON.stringify([machine.cluster, machine.node.node_id]));
            if (this.bridge === bridge && !this.disposed && this.visible) { await this.updateInventory(machine); }
        } finally { this.sessionOperations.delete(key); }
    }
    private key(target: Pane): string {
        const session = target.parent.parent;
        return remotePaneKey(this.bridge?.root ?? '', session.machine.cluster, session.machine.node.node_id,
            session.inventory.server_generation ?? '', session.session.id, target.parent.window.id, target.pane.id);
    }
    private invalidate(machine: Machine): void {
        // ARC publishes the corresponding snapshot. No per-client event triggers an SSH scan.
        void machine;
    }

    async reconnectActive(): Promise<boolean> {
        const entry = [...this.entries.values()].find(e => e.terminal === vscode.window.activeTerminal);
        if (!entry) { return false; }
        await this.attach(entry.target, true);
        return true;
    }

    private async attach(target: Pane, force = false): Promise<void> {
        const key = this.key(target);
        const pending = this.connecting.get(key);
        if (pending) { this.entries.get(key)?.terminal.show(); return pending; }
        const operation = this.open(target, key, force);
        this.connecting.set(key, operation);
        try { await operation; }
        finally { if (this.connecting.get(key) === operation) { this.connecting.delete(key); } }
    }

    private async open(target: Pane, key: string, force: boolean): Promise<void> {
        const bridge = this.bridge;
        if (!bridge || this.disposed) { return; }
        const previous = this.entries.get(key);
        if (previous) {
            previous.terminal.show();
            if (!force && previous.pty.isConnecting()) { return; }
            if (!force && await previous.client.checkHealth()) { return; }
            // A close or configuration change may have happened during the health check.
            if (this.disposed || this.bridge !== bridge || this.entries.get(key) !== previous) { return; }
            this.entries.delete(key); this.clients.delete(previous.client);
            previous.pty.prepareForReconnect(); previous.terminal.dispose(); previous.client.disconnect();
        }
        const { machine, inventory, session } = target.parent.parent;
        const client = new TmuxControlClient(session.id, '', '');
        client.setVersion(inventory.tmux_version);
        this.clients.add(client);
        const title = this.terminalTitle(target);
        const cancel = () => { this.clients.delete(client); client.disconnect(); };
        const pty = new RemoteTmuxTerminal(client,
            { windowId: target.parent.window.id, paneId: target.pane.id, windowIndex: target.parent.window.index, name: title },
            title, {
                open: async report => {
                    const started = Date.now();
                    this.log(`Remote tmux connecting: ${title}; node=${machine.node.node_id}`);
                    report(`${title} · ${machine.node.hostname}`);
                    report(`等待 SSH / tmux 握手（ARC 超时 ${machine.timeout / 1000} 秒）…`);
                    await client.connect({ attachOnly: true,
                        controlProcess: bridge.control(['connect', '--target', target.pane.target], machine.timeout) });
                    if (!pty.isConnecting()) { cancel(); return; }
                    if (this.disposed || this.bridge !== bridge) { throw new Error('Arnold connection settings changed'); }
                    report('SSH / tmux 已连接，正在核对会话…');
                    // Pin identity through the new channel before allowing any keyboard input.
                    const actual = await client.sendCommand(`display-message -p -t ${session.id}:${target.parent.window.id}.${target.pane.id} "#{pid} #{session_id} #{window_id} #{pane_id}"`);
                    if (actual[0] !== `${target.pane.serverPid} ${session.id} ${target.parent.window.id} ${target.pane.id}`) {
                        throw new Error('Remote tmux target changed; refresh the tree');
                    }
                    this.log(`Remote tmux connected: ${title}; ${Date.now() - started}ms`);
                },
                cancel,
                failed: error => {
                    this.log(`Remote tmux ${title}: ${error}`);
                    void vscode.window.showErrorMessage(`Remote tmux ${title}: ${error}`);
                },
                ready: () => {
                    // The initial focus event now precedes SSH; select the window once ready.
                    const entry = this.entries.get(key);
                    if (entry?.pty === pty && vscode.window.activeTerminal === entry.terminal) {
                        void pty.selectWindow().catch(error => this.log(String(error)));
                    }
                },
            }, () => this.disposed, this.log);
        try {
            const terminal = vscode.window.createTerminal({ name: title, pty });
            this.entries.set(key, { terminal, client, pty, target });
            pty.setTerminalNameProvider(() => terminal.name);
            void terminal.processId.then(() => pty.reassertTitle(), () => {});
            for (const event of ['window-add', 'window-close', 'window-renamed', 'session-renamed',
                'sessions-changed', 'layout-change', 'window-pane-changed']) {
                client.on(event, () => this.invalidate(machine));
            }
            terminal.show();
        } catch (error) {
            pty.close(); throw error;
        }
    }

    private closeConnections(): void {
        for (const entry of this.entries.values()) { entry.pty.prepareForReconnect(); entry.terminal.dispose(); }
        this.entries.clear();
        for (const client of this.clients) { client.disconnect(); }
        this.clients.clear();
    }
    dispose(): void {
        if (this.disposed) { return; }
        this.disposed = true; clearInterval(this.timer); this.closeConnections(); this.bridge?.dispose();
        for (const subscription of this.subscriptions) { subscription.dispose(); }
        this.changed.dispose();
    }
}
