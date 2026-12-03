import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

interface ShellExit { exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean }

/** 本机执行；独立进程组让超时及取消能终止同组子进程。 */
export async function executeShell(command: string, cwd: string, timeoutMs: number, signal: AbortSignal, append: (text: string) => void): Promise<ShellExit> {
  signal.throwIfAborted();
  if (process.platform === 'win32') throw new Error('Teaching shell currently supports macOS/Linux only');
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', 'LC_ALL']) if (process.env[key]) env[key] = process.env[key];
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = false;
    const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    child.stdout.on('data', b => append(decoders[0]!.write(b)));
    child.stderr.on('data', b => append(decoders[1]!.write(b)));
    const kill = (): void => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    signal.addEventListener('abort', kill, { once: true });
    const cleanup = (): void => { clearTimeout(timer); signal.removeEventListener('abort', kill); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', (exitCode, exitSignal) => {
      cleanup(); decoders.forEach(d => append(d.end()));
      if (signal.aborted) { reject(signal.reason); return; }
      resolve({ exitCode, signal: exitSignal, timedOut });
    });
    if (signal.aborted) kill();
  });
}

export async function runShell(command: string, cwd: string, timeoutMs: number, signal: AbortSignal) {
  let output = '', truncated = false;
  const result = await executeShell(command, cwd, timeoutMs, signal, text => {
    const room = Math.max(0, 16_000 - output.length);
    output += text.slice(0, room);
    if (text.length > room) truncated = true;
  });
  return { ...result, output, truncated };
}
