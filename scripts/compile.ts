import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { log } from './logger.js';

const ROOT_DIR = join(import.meta.dirname, '..');
const EXOPROC_DIR = join(ROOT_DIR, 'packages', 'exoproc');
const ENTRYPOINT = join(EXOPROC_DIR, 'src', 'cli.ts');

function parseArgs() {
  const args = process.argv.slice(2);
  let target: string | undefined;
  let outfile: string | undefined;
  let explain: string | undefined;

  for (const arg of args) {
    if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
    } else if (arg.startsWith('--outfile=')) {
      outfile = arg.slice('--outfile='.length);
    } else if (arg === '--explain' || arg.startsWith('--explain=')) {
      explain = arg;
    }
  }

  return { target, outfile, explain };
}

async function main() {
  const { target, outfile, explain } = parseArgs();

  const pkgJsonPath = join(EXOPROC_DIR, 'package.json');
  const { version } = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
    version: string;
  };

  const isWindowsHost = process.platform === 'win32';
  const defaultName =
    isWindowsHost || target === 'windows' ? 'exoproc.exe' : 'exoproc';
  const defaultOutDir = join(EXOPROC_DIR, 'dist');
  const finalOutfile = resolve(outfile ?? join(defaultOutDir, defaultName));
  const outParent = dirname(finalOutfile);
  if (!existsSync(outParent)) {
    mkdirSync(outParent, { recursive: true });
  }

  const start = performance.now();
  let tempDir: string | undefined;
  let result;

  try {
    if (!target) {
      // Bun 1.5.0 `--aot` rejects `--tsconfig-raw`, so bundle in a separate step first
      // to keep tsconfig.json `paths` from duplicating workspace `src/*` alongside `dist/*`.
      tempDir = mkdtempSync(join(tmpdir(), 'exoproc-aot-'));
      const tempBundle = join(tempDir, 'exoproc-bundle.js');

      log.info(
        `Bundling ${ENTRYPOINT} before native ${process.platform}-${process.arch} AOT compilation...`,
      );
      const bundleArgs: string[] = [
        'build',
        '--target=bun',
        '--define',
        'EXOPROC_AOT=true',
        '--tsconfig-raw={"compilerOptions":{}}',
        ENTRYPOINT,
        `--outfile=${tempBundle}`,
      ];
      const bundleResult = spawnSync(process.execPath, bundleArgs, {
        stdio: 'inherit',
        cwd: ROOT_DIR,
      });
      if (bundleResult.status !== 0) {
        log.fail('Bundle step before AOT compilation failed.');
        process.exit(1);
      }

      log.info(
        `Compiling native ${process.platform}-${process.arch} AOT binary with --aot --trim...`,
      );
      const aotArgs: string[] = [
        'build',
        '--compile',
        '--aot',
        '--trim',
        '--aot-allow-code-from-disk',
      ];
      if (explain) {
        aotArgs.push(explain);
      }
      const assets = [
        join(ROOT_DIR, 'packages', 'xffi', 'dist', 'waiter-worker.js'),
        join(ROOT_DIR, 'packages', 'xffi', 'dist', 'local-call-worker.js'),
        join(ROOT_DIR, '.agents', 'skills', 'exoproc', 'SKILL.md'),
      ];
      for (const asset of assets) {
        if (existsSync(asset)) {
          aotArgs.push('--asset', asset);
        }
      }
      if (isWindowsHost) {
        aotArgs.push(
          '--windows-title=Exoproc',
          '--windows-description=Native Windows x64 Instrumentation & Dynamic Plugin Host',
          `--windows-version=${version}.0`,
        );
      }
      aotArgs.push(tempBundle, `--outfile=${finalOutfile}`);

      log.info(`Entrypoint : ${ENTRYPOINT}`);
      log.info(`Output     : ${finalOutfile}`);

      result = spawnSync(process.execPath, aotArgs, {
        stdio: 'inherit',
        cwd: tempDir,
      });
    } else {
      const targetPlatform = target === 'windows' ? 'bun-windows-x64' : target;
      log.info(
        `Cross-compiling binary (--target=${targetPlatform}). Note: native --aot requires building on the target OS.`,
      );
      const crossArgs: string[] = [
        'build',
        '--compile',
        '--define',
        'EXOPROC_AOT=true',
        '--tsconfig-raw={"compilerOptions":{}}',
        `--target=${targetPlatform}`,
        ENTRYPOINT,
        `--outfile=${finalOutfile}`,
      ];

      log.info(`Entrypoint : ${ENTRYPOINT}`);
      log.info(`Output     : ${finalOutfile}`);

      result = spawnSync(process.execPath, crossArgs, {
        stdio: 'inherit',
        cwd: ROOT_DIR,
      });
    }
  } finally {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  if (result.status !== 0) {
    log.fail('AOT Compilation failed.');
    process.exit(1);
  }

  const elapsed = ((performance.now() - start) / 1000).toFixed(2);
  const sizeMb = existsSync(finalOutfile)
    ? (statSync(finalOutfile).size / (1024 * 1024)).toFixed(2)
    : 'unknown';

  log.done(
    `Successfully generated AOT executable in ${elapsed}s (${sizeMb} MB)`,
  );
  log.line();
  log.info('Capabilities bundled into single executable:');
  log.info(
    '  - Default / No args : Starts 21-tool core stdio MCP server + configured plugins',
  );
  log.info('  - "exoproc setup"   : Interactive AI agent configuration wizard');
  log.info('  - "exoproc plugin"  : Install/manage external plugins');
  log.info('  - "exoproc doctor"  : Health and dependency diagnostics');
  log.info('  - "exoproc ps|windows|screenshot|compile|exec|run"');
}

main().catch((err) => {
  log.fail(`Error: ${err.message}`);
  process.exit(1);
});
