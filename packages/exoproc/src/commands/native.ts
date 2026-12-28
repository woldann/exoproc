import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileC } from '../mcp/tools/compile.js';
import { listWindows, takeScreenshot } from '../mcp/tools/desktop.js';
import { executeCode, executeLocalCode } from '../mcp/tools/execution.js';
import { listProcesses } from '../mcp/tools/process.js';
import { closeAccessor, openAccessor } from '../mcp/tools/session.js';
import { ensureExoprocHostModules } from '../host-modules.js';

export interface ScreenshotCliOptions {
  outputPath?: string;
  pid?: number;
  hwnd?: string;
  title?: string;
}

export interface ExecCliOptions {
  code: string;
  pid?: number;
  json?: boolean;
}

export interface CompileCliOptions {
  codeOrPath: string;
  entry?: string;
  disassemble?: boolean;
  json?: boolean;
}

function printExecResult(
  res: { logs?: string[]; result?: unknown },
  json?: boolean,
): void {
  if (json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (res.logs?.length) console.log(res.logs.join('\n'));
  if (res.result !== undefined && res.result !== null) {
    console.log(JSON.stringify(res.result, null, 2));
  }
}

export async function commandPs(
  options: { json?: boolean } = {},
): Promise<void> {
  const procs = await listProcesses();
  if (options.json) {
    console.log(JSON.stringify(procs, null, 2));
    return;
  }
  console.log(`\nFound ${procs.length} running processes:\n`);
  console.log(`${'PID'.padEnd(10)} NAME`);
  console.log(`${'-'.repeat(8).padEnd(10)} ${'-'.repeat(30)}`);
  for (const p of procs) {
    console.log(`${String(p.pid).padEnd(10)} ${p.name}`);
  }
  console.log();
}

export async function commandWindows(
  options: { json?: boolean } = {},
): Promise<void> {
  const wins = await listWindows();
  if (options.json) {
    console.log(JSON.stringify(wins, null, 2));
    return;
  }
  console.log(`\nFound ${wins.length} visible desktop windows:\n`);
  console.log(
    `${'HWND'.padEnd(12)} ${'PID'.padEnd(8)} ${'CLASS'.padEnd(20)} TITLE`,
  );
  console.log(
    `${'-'.repeat(10).padEnd(12)} ${'-'.repeat(6).padEnd(8)} ${'-'.repeat(18).padEnd(20)} ${'-'.repeat(30)}`,
  );
  for (const w of wins) {
    console.log(
      `${(w.hwnd || '').padEnd(12)} ${String(w.pid).padEnd(8)} ${(w.className || '').slice(0, 18).padEnd(20)} ${w.title || '(no title)'}`,
    );
  }
  console.log();
}

export async function commandScreenshot(
  options: ScreenshotCliOptions,
): Promise<void> {
  const result = await takeScreenshot(options);
  if (result.success) {
    console.log(
      `\nScreenshot saved: ${result.filePath} (${result.width}x${result.height})\n`,
    );
  } else {
    console.error('\nFailed to capture screenshot:', result);
  }
}

export async function commandRun(scriptPath: string): Promise<void> {
  const absPath = resolve(process.cwd(), scriptPath);
  if (!existsSync(absPath)) {
    console.error(`Script not found: ${absPath}`);
    process.exit(1);
  }
  ensureExoprocHostModules();
  const res = await executeLocalCode({ code: readFileSync(absPath, 'utf8') });
  printExecResult(res);
  if (!res.success) {
    console.error('Script error:', res.result);
    process.exit(1);
  }
}

export async function commandExec(options: ExecCliOptions): Promise<void> {
  ensureExoprocHostModules();
  if (!options.pid) {
    printExecResult(
      await executeLocalCode({ code: options.code }),
      options.json,
    );
    return;
  }
  const session = await openAccessor({ pid: options.pid });
  try {
    printExecResult(
      await executeCode({ session: session.sessionId, code: options.code }),
      options.json,
    );
  } finally {
    await closeAccessor({ session: session.sessionId });
  }
}

export async function commandCompile(
  options: CompileCliOptions,
): Promise<void> {
  const code = existsSync(options.codeOrPath)
    ? readFileSync(options.codeOrPath, 'utf8')
    : options.codeOrPath;
  const result = await compileC({
    code,
    entry: options.entry,
    disassemble: options.disassemble ?? true,
  });
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    if (!result.success) process.exit(1);
    return;
  }
  if (!result.success) {
    console.error('\nCompilation error:', result.error);
    process.exit(1);
  }
  console.log(
    `\nSuccessfully compiled x86_64 machine code (${result.size} bytes):`,
  );
  console.log(`Hex: ${result.bytesHex}\n`);
  if (result.instructions?.length) {
    console.log('Disassembly:');
    for (const inst of result.instructions) {
      console.log(
        `  ${inst.address}: ${inst.mnemonic.padEnd(8)} ${inst.opStr || ''} (${inst.bytes})`,
      );
    }
  }
  console.log();
}
