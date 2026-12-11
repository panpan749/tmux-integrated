import { spawn } from 'child_process';

/** A tmux -C channel has pipes, so it needs neither a local tmux nor node-pty. */
export interface ControlProcess {
    command: string;
    args: string[];
    cwd: string;
    timeoutMs: number;
}

export function spawnControlProcess(options: ControlProcess) {
    const child = spawn(options.command, options.args, {
        cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
    });
    let diagnostic = '';
    const recordError = (text: string) => { diagnostic = (diagnostic + text).slice(-8192); };
    child.stderr.on('data', data => recordError(data.toString()));
    child.on('error', error => recordError(error.message));
    child.stdin.on('error', error => recordError(error.message));
    return {
        pid: child.pid ?? 0,
        diagnostic: () => diagnostic.trim(),
        onData(callback: (data: Uint8Array) => void) {
            child.stdout.on('data', callback);
            return { dispose: () => { child.stdout.off('data', callback); } };
        },
        onExit(callback: (event: { exitCode: number }) => void) {
            const listener = (code: number | null) => callback({ exitCode: code ?? 1 });
            child.on('close', listener);
            return { dispose: () => { child.off('close', listener); } };
        },
        write(data: string) {
            if (child.stdin.destroyed) { throw new Error('Remote tmux connection closed'); }
            // The local -CC PTY translates CR to LF; pipe-based -C needs LF explicitly.
            child.stdin.write(data.replace(/\r$/, '\n'));
        },
        resize() { /* tmux receives refresh-client -C over the control protocol */ },
        kill() {
            child.stdin.end();
            try {
                if (process.platform !== 'win32' && child.pid) { process.kill(-child.pid, 'SIGTERM'); }
                else { child.kill(); }
            } catch { /* child already exited */ }
        },
    };
}
