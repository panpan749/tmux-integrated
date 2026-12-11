import * as vscode from 'vscode';
import { TmuxControlClient } from './tmuxControlClient';
import { TmuxTerminal } from './tmuxTerminalProvider';

/** Show a terminal before SSH starts, but allow input only after identity validation. */
export class RemoteTmuxTerminal extends TmuxTerminal {
    private state: 'pending' | 'connecting' | 'ready' | 'failed' | 'closed' = 'pending';
    private opening: Promise<void> | undefined;
    private dimensions: vscode.TerminalDimensions | undefined;

    constructor(
        client: TmuxControlClient,
        window: { windowId: string; paneId: string; windowIndex: number; name: string },
        title: string,
        private readonly connection: {
            open: (report: (message: string) => void) => Promise<void>;
            cancel: () => void;
            failed: (error: unknown) => void;
            ready: () => void;
        },
        isDeactivating: () => boolean,
        log: (message: string) => void,
    ) {
        super(client, undefined, {}, undefined, true, window,
            { onWindowDetached: connection.cancel, onWindowAttachFailed: () => {
                if (!this.isClosed()) { this.state = 'failed'; }
                connection.cancel();
            } },
            isDeactivating, log, () => false, undefined, title);
    }

    isConnecting(): boolean { return this.state === 'pending' || this.state === 'connecting'; }
    private isClosed(): boolean { return this.state === 'closed'; }

    open(initialDimensions: vscode.TerminalDimensions | undefined): Promise<void> {
        if (this.isClosed()) { return Promise.resolve(); }
        this.dimensions = initialDimensions;
        this.opening ??= this.connectAndOpen();
        return this.opening;
    }

    private async connectAndOpen(): Promise<void> {
        this.state = 'connecting';
        const report = (message: string) => {
            if (!this.isClosed()) { this.writeEmitter.fire(`${message}\r\n`); }
        };
        report('正在连接远程 tmux；关闭此终端可取消。');
        try {
            await this.connection.open(report);
            if (this.isClosed()) { return; }
            // The connecting text must not shift the remote pane's cursor coordinates.
            this.writeEmitter.fire('\x1b[2J\x1b[H');
            const dimensions = this.dimensions;
            await super.open(dimensions);
            if (this.isClosed()) {
                // Closing while capture-pane was pending must not retain late listeners/timers.
                super.close();
                return;
            }
            if (!this.isConnecting()) { return; }
            this.state = 'ready';
            if (this.dimensions && this.dimensions !== dimensions) { super.setDimensions(this.dimensions); }
            this.connection.ready();
        } catch (error) {
            if (this.isClosed()) { return; }
            this.state = 'failed';
            this.connection.cancel();
            report(`连接失败：${String(error).replace(/\r?\n/g, '\r\n')}`);
            report('请检查 SSH / ARC 连接。修复后重新点击侧栏会话或执行 Reconnect。');
            // Retain the terminal so diagnostics remain readable.
            this.connection.failed(error);
        }
    }

    handleInput(data: string): void {
        if (this.state === 'ready') { super.handleInput(data); }
    }

    setDimensions(dimensions: vscode.TerminalDimensions): void {
        this.dimensions = dimensions;
        if (this.state === 'ready') { super.setDimensions(dimensions); }
    }

    prepareForReconnect(): void {
        this.cancel();
        super.prepareForReconnect();
    }

    close(): void {
        this.cancel();
        super.close();
    }

    private cancel(): void {
        if (this.isClosed()) { return; }
        this.state = 'closed';
        // The base terminal only detaches after a window was attached; SSH startup also needs cancellation.
        this.connection.cancel();
    }
}
