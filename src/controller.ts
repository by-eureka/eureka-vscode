import { spawn, ChildProcess } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import * as path from 'node:path';
import { controllerArguments, dockerExecutable, DockerRuntime } from './docker';
import { buildInvocation, controllerEnv } from './invocation';

/** Both launchers stop the harness when the extension closes its private input pipe. */
export function launchController(invocation: ReturnType<typeof buildInvocation>, directory: string, apiKey?: string, docker?: { storage: string; runtime: DockerRuntime }): ChildProcess {
  const log = openSync(path.join(directory, 'run.log'), 'wx', 0o600);
  try {
    if (docker) {
      const args = controllerArguments(docker.runtime, docker.storage, directory);
      const child = spawn(dockerExecutable(), args, { env: controllerEnv(undefined), stdio: ['pipe', log, log] });
      // Keep stdin open as the cancellation channel. A failed Docker connection may
      // close the pipe before this write; the child error/exit reports the failure.
      child.stdin!.on('error', () => {});
      const request = { ...invocation, args: [...invocation.args, '--docker-verifier', '--packages-volume', docker.runtime.volume], key: apiKey };
      const imageIndex = request.args.indexOf('--image');
      if (imageIndex >= 0) request.args[imageIndex + 1] = docker.runtime.image;
      child.stdin!.write(JSON.stringify(request) + '\n');
      return child;
    }
    const supervisor = path.resolve(__dirname, '../../scripts/native-controller.py');
    const child = spawn('python3', ['-I', supervisor, invocation.executable, ...invocation.args], {
      cwd: invocation.cwd, env: controllerEnv(apiKey), stdio: ['pipe', log, log], shell: false,
    });
    child.stdin!.on('error', () => {});
    return child;
  } finally { closeSync(log); }
}

/** Older controllers also returned 2 for argument errors. Those exits leave the new store empty and create no trace. */
export async function rejectedBeforeRun(directory: string): Promise<boolean> {
  try {
    await lstat(path.join(directory, 'trace.jsonl'));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  try {
    const store = await opendir(path.join(directory, 'store'));
    try { return await store.read() === null; } finally { await store.close(); }
  } catch {
    return false;
  }
}

export function stopController(child: ChildProcess) {
  if (child.stdin) child.stdin.end();
  else child.kill('SIGTERM');
}
