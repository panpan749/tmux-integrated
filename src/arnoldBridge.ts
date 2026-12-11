import * as path from 'path';
import { ControlProcess, spawnControlProcess } from './processTransport';

export interface ArnoldNode {
    node_id: string;
    hostname: string;
    platform_cluster_id: string;
    cluster_number: number;
    worker_number: number;
    state: string;
    tmuxEvents?: boolean;
    snapshot?: ArnoldInventory;
}
export interface ArnoldNodes {
    cluster_id: string;
    connect_timeout_ms: number;
    nodes: ArnoldNode[];
}
export interface ArnoldPane { id: string; index: number; active: boolean; directory: string; target: string; serverPid: number }
export interface ArnoldWindow { id: string; index: number; name: string; active?: boolean; panes: ArnoldPane[] }
export interface ArnoldSession { id: string; name: string; directory?: string; windows: ArnoldWindow[] }
export interface ArnoldInventory {
    cluster_id: string;
    node_id: string;
    server_generation?: string;
    tmux_version: string;
    sessions: ArnoldSession[];
    source?: string;
    publisherId?: string;
    revision?: number;
}

export function remotePaneKey(root: string, cluster: string, node: string, generation: string,
    session: string, window: string, pane: string): string {
    return JSON.stringify([root, cluster, node, generation, session, window, pane]);
}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new Error('Invalid Arnold response'); }
    return value as Record<string, unknown>;
}
function text(value: unknown): string {
    if (typeof value !== 'string') { throw new Error('Invalid Arnold string field'); }
    return value;
}
function integer(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) { throw new Error('Invalid Arnold number'); }
    return value;
}
function array(value: unknown): unknown[] {
    if (!Array.isArray(value)) { throw new Error('Invalid Arnold list'); }
    return value;
}
function objectId(value: unknown, prefix: string): string {
    const id = text(value);
    if (!new RegExp(`^\\${prefix}[0-9]+$`).test(id)) { throw new Error('Invalid tmux object ID'); }
    return id;
}
export function protocol(value: unknown): Record<string, unknown> {
    const result = record(value);
    if (result.protocol !== 'arnold-tmux' || result.protocol_version !== 1) {
        throw new Error('Unsupported Arnold tmux protocol. Update Arnold and the extension together.');
    }
    if (typeof result.error === 'string') { throw new Error(result.error); }
    return result;
}
export function parseNodes(value: unknown): ArnoldNodes {
    const result = protocol(value);
    const timeout = integer(result.connect_timeout_ms);
    if (!timeout) { throw new Error('Missing ARC connection timeout'); }
    const nodes = array(result.nodes).map(value => {
        const row = record(value);
        let snapshot: ArnoldInventory | undefined;
        if (row.tmux_snapshot) {
            try { snapshot = parseInventory(row.tmux_snapshot, text(result.cluster_id), text(row.node_id)); }
            catch { /* the subscription reports current publisher errors */ }
        }
        return { node_id: text(row.node_id), hostname: text(row.hostname),
            platform_cluster_id: text(row.platform_cluster_id),
            cluster_number: integer(row.cluster_number), worker_number: integer(row.worker_number),
            state: text(row.state), tmuxEvents: row.tmux_events === true, snapshot };
    });
    if (new Set(nodes.map(n => n.node_id)).size !== nodes.length) { throw new Error('Duplicate Arnold node identity'); }
    return { cluster_id: text(result.cluster_id), connect_timeout_ms: timeout, nodes };
}
export function parseInventory(value: unknown, cluster: string, node: string): ArnoldInventory {
    const result = protocol(value);
    if (result.cluster_id !== cluster || result.node_id !== node) { throw new Error('Arnold response identity mismatch'); }
    const sessions = array(result.sessions).map(value => {
        const session = record(value);
        return { id: objectId(session.id, '$'), name: text(session.name),
            directory: session.directory === undefined ? undefined : text(session.directory),
            windows: array(session.windows).map(value => {
            const window = record(value);
            return { id: objectId(window.id, '@'), index: integer(window.index), name: text(window.name), active: window.active === true,
                panes: array(window.panes).map(value => {
                    const pane = record(value);
                    const target = text(pane.target);
                    const decoded = protocol(JSON.parse(Buffer.from(target, 'base64url').toString('utf8')));
                    const id = objectId(pane.id, '%');
                    if (decoded.cluster_id !== cluster || decoded.node_id !== node
                        || decoded.server_generation !== result.server_generation
                        || decoded.session_id !== session.id || decoded.window_id !== window.id || decoded.pane_id !== id) {
                        throw new Error('Arnold pane target identity mismatch');
                    }
                    return { id, index: integer(pane.index), directory: text(pane.directory), active: pane.active === true,
                        target, serverPid: integer(decoded.server_pid) };
                }) };
        }) };
    });
    const generation = sessions.length ? text(result.server_generation) : undefined;
    return { cluster_id: cluster, node_id: node, server_generation: generation,
        tmux_version: text(result.tmux_version), sessions,
        source: result.source === undefined ? undefined : text(result.source),
        publisherId: result.publisher_id === undefined ? undefined : text(result.publisher_id),
        revision: result.revision === undefined ? undefined : integer(result.revision) };
}

/** An unsolicited stream: it sends no list requests and has no polling timer. */
export class JsonPushReader {
    private readonly process: ReturnType<typeof spawnControlProcess>;
    private buffer = Buffer.alloc(0);
    private timer: ReturnType<typeof setTimeout> | undefined;
    closed = false;

    constructor(options: ControlProcess, private readonly onValue: (value: unknown) => void,
        private readonly onError: (error: Error) => void, private readonly onClose: () => void = () => {}) {
        this.process = spawnControlProcess(options);
        if (options.timeoutMs > 0) {
            this.timer = setTimeout(() => this.fail(new Error('ARC tmux subscription timed out')), options.timeoutMs);
        }
        this.process.onData(data => {
            this.buffer = Buffer.concat([this.buffer, data]);
            if (this.buffer.length > 4 * 1024 * 1024) { this.fail(new Error('ARC tmux snapshot exceeds 4 MiB')); return; }
            let end: number;
            while ((end = this.buffer.indexOf(10)) !== -1) {
                const line = this.buffer.subarray(0, end).toString('utf8');
                this.buffer = this.buffer.subarray(end + 1);
                clearTimeout(this.timer);
                try { this.onValue(JSON.parse(line)); }
                catch (error) { this.onError(error instanceof Error ? error : new Error(String(error))); }
            }
        });
        this.process.onExit(({ exitCode }) => this.fail(new Error(
            this.process.diagnostic() || `ARC tmux subscription exited (${exitCode})`)));
    }
    private fail(error: Error): void {
        if (this.closed) { return; }
        this.dispose();
        this.onError(error);
    }
    dispose(): void {
        if (this.closed) { return; }
        this.closed = true; clearTimeout(this.timer); this.process.kill(); this.onClose();
    }
}

/** A single reader serves sequential polls, including while no tmux server exists. */
export class JsonLineReader {
    private readonly process: ReturnType<typeof spawnControlProcess>;
    private buffer = Buffer.alloc(0);
    private pending: { promise: Promise<unknown>; resolve: (value: unknown) => void; reject: (error: Error) => void;
        timer?: ReturnType<typeof setTimeout> } | undefined;
    closed = false;

    constructor(private readonly options: ControlProcess) {
        this.process = spawnControlProcess(options);
        this.process.onData(data => {
            this.buffer = Buffer.concat([this.buffer, data]);
            if (this.buffer.length > 4 * 1024 * 1024) { this.fail(new Error('Arnold response exceeds 4 MiB')); return; }
            let end: number;
            while ((end = this.buffer.indexOf(10)) !== -1) {
                const line = this.buffer.subarray(0, end).toString('utf8');
                this.buffer = this.buffer.subarray(end + 1);
                try {
                    const value: unknown = JSON.parse(line);
                    const pending = this.pending;
                    this.pending = undefined;
                    clearTimeout(pending?.timer);
                    pending?.resolve(value);
                } catch { this.fail(new Error('Arnold reader returned invalid JSON')); return; }
            }
        });
        this.process.onExit(({ exitCode }) => this.fail(new Error(
            this.process.diagnostic() || `Arnold reader exited (${exitCode})`)));
    }

    read(): Promise<unknown> {
        if (this.closed) { return Promise.reject(new Error('Arnold reader is closed')); }
        if (this.pending) { return this.pending.promise; }
        let resolve!: (value: unknown) => void;
        let reject!: (error: Error) => void;
        const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
        this.pending = { promise, resolve, reject };
        if (this.options.timeoutMs) {
            this.pending.timer = setTimeout(() => this.fail(new Error('Arnold query timed out')), this.options.timeoutMs);
        }
        try { this.process.write('list\n'); }
        catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
        return promise;
    }

    private fail(error: Error): void {
        if (this.closed) { return; }
        this.closed = true;
        clearTimeout(this.pending?.timer);
        this.pending?.reject(error);
        this.pending = undefined;
        this.process.kill();
    }
    dispose(): void { this.fail(new Error('Arnold reader was closed')); }
}

export class ArnoldBridge {
    private readonly readers = new Map<string, JsonLineReader>();
    private readonly mutations = new Set<ReturnType<typeof spawnControlProcess>>();
    private readonly subscriptions = new Set<JsonPushReader>();
    constructor(readonly root: string) {}

    control(args: string[], timeoutMs: number) {
        return { command: 'bash', args: [path.join(this.root, 'node/agent.sh'), '--json', 'tmux', ...args],
            cwd: this.root, timeoutMs };
    }

    private query(key: string, args: string[], timeoutMs = 0): Promise<unknown> {
        let reader = this.readers.get(key);
        if (!reader || reader.closed) {
            reader = new JsonLineReader(this.control(args, timeoutMs));
            this.readers.set(key, reader);
        }
        return reader.read();
    }

    async nodes(): Promise<ArnoldNodes> { return parseNodes(await this.query('nodes', ['observe-nodes'])); }
    async inventory(cluster: string, node: string, timeoutMs: number): Promise<ArnoldInventory> {
        return parseInventory(await this.query(JSON.stringify([cluster, node]),
            ['observe', '--cluster-id', cluster, '--node-id', node], timeoutMs), cluster, node);
    }
    subscribeLocal(onChange: () => void, onError: (error: Error) => void): JsonPushReader {
        const reader: JsonPushReader = new JsonPushReader(this.control(['watch-local'], 0), value => {
            protocol(value);
            onChange();
        }, error => {
            if (reader.closed) { this.subscriptions.delete(reader); }
            onError(error);
        }, () => this.subscriptions.delete(reader));
        this.subscriptions.add(reader);
        return reader;
    }
    subscribe(cluster: string, node: string, timeoutMs: number,
        onValue: (value: ArnoldInventory) => void, onError: (error: Error) => void): JsonPushReader {
        const reader: JsonPushReader = new JsonPushReader(this.control(['subscribe', '--cluster-id', cluster, '--node-id', node], timeoutMs), value => {
            const inventory = parseInventory(value, cluster, node);
            if (inventory.source !== 'arc-events' || !inventory.publisherId || inventory.revision === undefined) {
                throw new Error('ARC has no tmux event publisher; run arc reload on the node');
            }
            onValue(inventory);
        }, error => {
            if (reader.closed) { this.subscriptions.delete(reader); }
            onError(error);
        }, () => this.subscriptions.delete(reader));
        this.subscriptions.add(reader);
        return reader;
    }

    /** Mutations use one-shot receipts and are never automatically retried. */
    async mutateSession(action: 'rename' | 'delete', target: string, timeoutMs: number, name?: string): Promise<void> {
        const locator = protocol(JSON.parse(Buffer.from(target, 'base64url').toString('utf8')));
        const args = [action, '--target', target];
        if (action === 'rename') { args.push(`--name=${name ?? ''}`); }
        const result = await new Promise<unknown>((resolve, reject) => {
            const child = spawnControlProcess(this.control(args, timeoutMs));
            this.mutations.add(child);
            const chunks: Buffer[] = [];
            let size = 0;
            const uncertain = (message: string) => new Error(`${message}。操作结果可能未收到，请先刷新核对，不会自动重试。`);
            const timer = setTimeout(() => {
                reject(uncertain('远程 tmux 操作等待超时')); child.kill();
            }, timeoutMs);
            child.onData(data => {
                size += data.length;
                if (size > 4 * 1024 * 1024) {
                    reject(uncertain('远程 tmux 回执过大')); child.kill();
                } else { chunks.push(Buffer.from(data)); }
            });
            child.onExit(({ exitCode }) => {
                clearTimeout(timer);
                this.mutations.delete(child);
                if (exitCode) { reject(uncertain(child.diagnostic() || `Arnold exited (${exitCode})`)); return; }
                try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
                catch { reject(uncertain('远程 tmux 回执无效')); }
            });
        });
        const receipt = protocol(result);
        if (receipt.cluster_id !== locator.cluster_id || receipt.node_id !== locator.node_id
            || receipt.session_id !== locator.session_id || receipt.action !== action || receipt.applied !== true) {
            throw new Error('远程 tmux 回执身份不匹配，请先刷新核对；操作不会自动重试。');
        }
    }
    retainNodes(cluster: string, nodes: string[]): void {
        const wanted = new Set(['nodes', ...nodes.map(node => JSON.stringify([cluster, node]))]);
        for (const [key, reader] of this.readers) {
            if (!wanted.has(key)) { reader.dispose(); this.readers.delete(key); }
        }
    }
    stopReaders(): void {
        for (const reader of this.readers.values()) { reader.dispose(); }
        this.readers.clear();
        for (const reader of this.subscriptions) { reader.dispose(); }
        this.subscriptions.clear();
    }
    dispose(): void {
        this.stopReaders();
        for (const child of this.mutations) { child.kill(); }
        this.mutations.clear();
    }
}
