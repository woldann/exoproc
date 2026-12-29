import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const PLUGIN_PATH = join(ROOT, 'scripts', 'bench-plugin.ts');
const DEFAULT_EXE = join(ROOT, 'packages', 'exoproc', 'dist', 'exoproc.exe');

function resolveRunner(): { cmd: string; args: string[] } {
  const custom = process.env.EXOPROC_BIN;
  if (custom) {
    return { cmd: custom, args: ['--plugin', PLUGIN_PATH, 'bench'] };
  }
  if (existsSync(DEFAULT_EXE)) {
    return { cmd: DEFAULT_EXE, args: ['--plugin', PLUGIN_PATH, 'bench'] };
  }
  return {
    cmd: process.execPath,
    args: [
      'run',
      join(ROOT, 'packages', 'exoproc', 'dist', 'cli.js'),
      '--plugin',
      PLUGIN_PATH,
      'bench',
    ],
  };
}

const runner = resolveRunner();
const res = Bun.spawnSync([runner.cmd, ...runner.args], {
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit',
});
process.exit(res.exitCode ?? 1);
