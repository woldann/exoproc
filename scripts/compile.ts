import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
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

  const buildArgs: string[] = [
    'build',
    '--compile',
    '--define',
    'EXOPROC_AOT=true',
    // Prevent tsconfig.json `paths` from pulling workspace `src/*` alongside `dist/*`
    // (fixes 72 duplicated modules & split singletons inside the single binary).
    '--tsconfig-raw={"compilerOptions":{}}',
  ];

  if (!target) {
    // Native AOT compilation with API trimming (Bun 1.5.0+).
    // `--aot-allow-code-from-disk` is required so the single AOT binary can
    // dynamically `import()` user-installed external plugins.
    log.info(
      `Compiling native ${process.platform}-${process.arch} AOT binary with --aot --trim...`,
    );
    buildArgs.push('--aot', '--trim', '--aot-allow-code-from-disk');
    if (explain) {
      buildArgs.push(explain);
    }
    const assets = [
      join(ROOT_DIR, 'packages', 'xffi', 'dist', 'waiter-worker.js'),
      join(ROOT_DIR, 'packages', 'xffi', 'dist', 'local-call-worker.js'),
      join(ROOT_DIR, '.agents', 'skills', 'exoproc', 'SKILL.md'),
    ];
    for (const asset of assets) {
      if (existsSync(asset)) {
        buildArgs.push('--asset', asset);
      }
    }
    if (isWindowsHost) {
      buildArgs.push(
        '--windows-title=Exoproc',
        '--windows-description=Native Windows x64 Instrumentation & Dynamic Plugin Host',
        `--windows-version=${version}.0`,
      );
    }
  } else {
    const targetPlatform = target === 'windows' ? 'bun-windows-x64' : target;
    log.info(
      `Cross-compiling binary (--target=${targetPlatform}). Note: native --aot requires building on the target OS.`,
    );
    buildArgs.push(`--target=${targetPlatform}`);
  }

  buildArgs.push(ENTRYPOINT, `--outfile=${finalOutfile}`);

  log.info(`Entrypoint : ${ENTRYPOINT}`);
  log.info(`Output     : ${finalOutfile}`);

  const start = performance.now();
  const result = spawnSync(process.execPath, buildArgs, {
    stdio: 'inherit',
    cwd: ROOT_DIR,
  });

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
    '  - Default / No args : Starts 20-tool core stdio MCP server + configured plugins',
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
