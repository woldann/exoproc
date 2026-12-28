import { ToolhelpSnapshot } from 'bun-winapi';
import { ToolhelpSnapshotFlag } from 'bun-xffi';

export interface ProcessItem {
  pid: number;
  name: string;
  commandLine?: string;
}

export interface SpawnProcessOptions {
  command?: string;
  executable?: string;
  path?: string;
  args?: string[];
  detached?: boolean;
  cwd?: string;
}

export interface SpawnProcessResult {
  success: boolean;
  pid?: number;
  launcherPid?: number;
  message: string;
}

export interface ExecuteCommandOptions {
  command: string;
  timeoutMs?: number;
  cwd?: string;
}

export interface ExecuteCommandResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Lists all running processes on the Windows target.
 */
export async function listProcesses(): Promise<ProcessItem[]> {
  const snap = new ToolhelpSnapshot(ToolhelpSnapshotFlag.SNAPPROCESS);
  const list: ProcessItem[] = [];
  for (const p of snap.getProcesses()) {
    list.push({ pid: p.pid, name: p.name });
  }
  snap.close();
  return list;
}

/**
 * Spawns a process on the target system (e.g. notepad.exe, calc.exe, or any executable).
 */
export async function spawnProcess(
  options: SpawnProcessOptions,
): Promise<SpawnProcessResult> {
  const cmd = (
    options.command ??
    options.executable ??
    options.path ??
    ''
  ).trim();
  if (!cmd) {
    return {
      success: false,
      message: 'Missing command/executable to spawn.',
    };
  }

  const beforeProcs = await listProcesses().catch(() => [] as ProcessItem[]);
  const beforePids = new Set(beforeProcs.map((p) => p.pid));

  const detached = options.detached ?? true;
  const needsShell = /[|&><;]/.test(cmd);
  let argv: string[];
  if (needsShell) {
    argv =
      process.platform === 'win32'
        ? ['cmd.exe', '/d', '/s', '/c', cmd]
        : ['/bin/sh', '-c', cmd];
  } else if ((options.args ?? []).length === 0 && /\s/.test(cmd)) {
    const parts = cmd.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [cmd];
    argv = parts.map((a) => a.replace(/^["']|["']$/g, ''));
  } else {
    argv = [cmd, ...(options.args ?? [])];
  }

  const child = Bun.spawn(argv, {
    cwd: options.cwd,
    stdout: detached ? 'ignore' : 'pipe',
    stderr: detached ? 'ignore' : 'pipe',
    stdin: 'ignore',
    detached,
  });

  if (detached) {
    child.unref();
  }

  let resolvedPid = child.pid;
  const baseExe = cmd
    .split(/[\\/\s]+/)
    .filter(Boolean)[0]
    ?.replace(/^["']|["']$/g, '')
    .toLowerCase();
  const baseNoExe = baseExe?.replace(/\.exe$/i, '');

  if (baseNoExe && baseNoExe !== 'cmd') {
    for (let attempt = 0; attempt < 8; attempt++) {
      await Bun.sleep(80);
      const afterProcs = await listProcesses().catch(() => [] as ProcessItem[]);
      const newMatch = afterProcs.find((p) => {
        if (beforePids.has(p.pid)) return false;
        const n = p.name.toLowerCase();
        return (
          n === `${baseNoExe}.exe` || n === baseExe || n.includes(baseNoExe)
        );
      });
      if (newMatch) {
        resolvedPid = newMatch.pid;
        break;
      }
    }
  }

  return {
    success: !!resolvedPid,
    pid: resolvedPid,
    ...(child.pid && child.pid !== resolvedPid
      ? { launcherPid: child.pid }
      : {}),
    message: resolvedPid
      ? `Successfully spawned "${cmd}" with PID ${resolvedPid}`
      : `Failed to spawn "${cmd}": No PID returned`,
  };
}

/**
 * Executes a shell command on the target system and captures stdout, stderr, and exit code.
 */
export async function executeCommand(
  options: ExecuteCommandOptions,
): Promise<ExecuteCommandResult> {
  const timeoutMs = options.timeoutMs ?? 15000;
  const shellArgv =
    process.platform === 'win32'
      ? ['cmd.exe', '/d', '/s', '/c', options.command]
      : ['/bin/sh', '-c', options.command];

  const proc = Bun.spawn(shellArgv, {
    cwd: options.cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {}
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      success: !timedOut && exitCode === 0,
      stdout,
      stderr: timedOut
        ? `${stderr}${stderr ? '\n' : ''}Command timed out after ${timeoutMs}ms`
        : stderr,
      exitCode: timedOut ? 1 : exitCode,
    };
  } finally {
    clearTimeout(timer);
  }
}
