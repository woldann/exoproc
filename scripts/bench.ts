import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const PLUGIN_PATH = join(ROOT, 'scripts', 'bench-plugin.ts');
const DEFAULT_EXE = join(ROOT, 'packages', 'exoproc', 'dist', 'exoproc.exe');

function resolveRunner(): { cmd: string; args: string[] } {
  const custom = process.env.EXOPROC_BIN;
  if (custom) {
    return { cmd: custom, args: ['bench'] };
  }
  if (existsSync(DEFAULT_EXE)) {
    return { cmd: DEFAULT_EXE, args: ['bench'] };
  }
  return {
    cmd: process.execPath,
    args: ['run', join(ROOT, 'packages', 'exoproc', 'dist', 'cli.js'), 'bench'],
  };
}

function main() {
  const tempDir = mkdtempSync(join(tmpdir(), 'exoproc-bench-'));
  const pluginDir = join(tempDir, '.exoproc');
  mkdirSync(pluginDir, { recursive: true });

  const configPath = join(pluginDir, 'plugins.json');
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        version: 1,
        plugins: [
          {
            name: 'bench',
            source: PLUGIN_PATH,
            enabled: true,
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  try {
    const runner = resolveRunner();
    const res = spawnSync(runner.cmd, runner.args, {
      cwd: tempDir,
      stdio: 'inherit',
    });
    if (res.error) throw res.error;
    process.exit(res.status ?? 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main();
