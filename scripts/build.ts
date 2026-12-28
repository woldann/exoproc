import { spawnSync } from 'node:child_process';
import {
  readdirSync,
  existsSync,
  readFileSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  unlinkSync,
} from 'node:fs';
import { join, basename } from 'node:path';
import type { BunPlugin } from 'bun';
import { log } from './logger.js';

const ROOT_DIR = join(import.meta.dirname, '..');
const PACKAGES_DIR = join(ROOT_DIR, 'packages');

function additionalExportEntries(
  pkgJson: Record<string, unknown>,
  pkgPath: string,
): string[] {
  const exportsField = pkgJson.exports;
  if (!exportsField || typeof exportsField !== 'object') return [];

  const entries: string[] = [];
  for (const [subpath, target] of Object.entries(
    exportsField as Record<string, unknown>,
  )) {
    if (subpath === '.') continue;
    const importPath =
      target && typeof target === 'object'
        ? (target as Record<string, unknown>).import
        : target;
    if (typeof importPath !== 'string') continue;

    const relativeSrc = importPath
      .replace(/^\.\/dist\//, '')
      .replace(/\.js$/, '.ts');
    const srcPath = join(pkgPath, 'src', relativeSrc);
    if (existsSync(srcPath)) entries.push(srcPath);
  }
  return entries;
}

function findPackageDirs(baseDir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const fullPath = join(baseDir, entry.name);
    if (existsSync(join(fullPath, 'package.json'))) {
      results.push(fullPath);
    } else {
      for (const sub of readdirSync(fullPath, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const subPath = join(fullPath, sub.name);
        if (existsSync(join(subPath, 'package.json'))) {
          results.push(subPath);
        }
      }
    }
  }
  return results;
}

function buildWorkspaceDistMap(packagePaths: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const pkgPath of packagePaths) {
    const pkgJsonPath = join(pkgPath, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    const pkgName = pkgJson.name as string | undefined;
    if (!pkgName) continue;
    const mainRel = (pkgJson.main as string | undefined) ?? './dist/index.js';
    map.set(pkgName, join(pkgPath, mainRel));
    const exportsField = pkgJson.exports as Record<string, unknown> | undefined;
    if (exportsField && typeof exportsField === 'object') {
      for (const [sub, target] of Object.entries(exportsField)) {
        if (sub === '.' || !sub.startsWith('./')) continue;
        const imp =
          typeof target === 'string'
            ? target
            : typeof target === 'object' && target !== null
              ? ((target as Record<string, string>).import ??
                (target as Record<string, string>).default)
              : undefined;
        if (imp) {
          map.set(`${pkgName}${sub.slice(1)}`, join(pkgPath, imp));
        }
      }
    }
  }
  return map;
}

function createWorkspaceDistPlugin(distMap: Map<string, string>): BunPlugin {
  return {
    name: 'workspace-dist-resolver',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        const resolved = distMap.get(args.path);
        if (resolved) {
          return { path: resolved };
        }
        return undefined;
      });
    },
  };
}

function logBuildFailure(
  label: string,
  logs: Array<BuildMessage | ResolveMessage>,
) {
  log.fail(`Failed to build ${label}`);
  for (const entry of logs) {
    console.error(entry);
  }
  process.exit(1);
}

/**
 * Builds all packages and test bundles in-process using programmatic `Bun.build`.
 */
async function buildAll() {
  log.info('Generating TypeScript declaration files...');
  const tscResult = spawnSync('bun', ['x', 'tsc', '-b', '--force'], {
    stdio: 'inherit',
  });
  if (tscResult.status !== 0) {
    log.fail('Failed to generate declaration files');
    process.exit(1);
  }

  const packagePaths = findPackageDirs(PACKAGES_DIR);
  const distPlugin = createWorkspaceDistPlugin(
    buildWorkspaceDistMap(packagePaths),
  );
  const isStandaloneFlag =
    process.argv.includes('--bundle') ||
    process.argv.includes('--standalone') ||
    process.env.STANDALONE_BUNDLE === '1';

  for (const pkgPath of packagePaths) {
    const entryPath = join(pkgPath, 'src', 'index.ts');
    if (!existsSync(entryPath)) continue;

    let pkgJson: Record<string, unknown> = {};
    const pkgJsonPath = join(pkgPath, 'package.json');
    if (existsSync(pkgJsonPath)) {
      try {
        pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      } catch (err) {
        log.warn(`Failed to parse package.json for ${pkgPath}: ${err}`);
      }
    }
    const pkgName = (pkgJson.name as string | undefined) ?? basename(pkgPath);
    log.info(`Building ${pkgName}...`);

    const srcDir = join(pkgPath, 'src');
    const workerEntries = readdirSync(srcDir)
      .filter((f) => f.endsWith('-worker.ts'))
      .map((f) => join(srcDir, f));
    const regularEntries = [
      entryPath,
      ...additionalExportEntries(pkgJson, pkgPath),
    ];
    const outdir = join(pkgPath, 'dist');
    const selfContainedMain =
      isStandaloneFlag && basename(pkgPath) === 'exoproc';

    if (regularEntries.length > 0) {
      const res = await Bun.build({
        entrypoints: regularEntries,
        root: srcDir,
        outdir,
        target: 'bun',
        sourcemap: 'none',
        external: selfContainedMain ? undefined : ['*'],
      });
      if (!res.success) {
        logBuildFailure(pkgName, res.logs);
      }
    }

    for (const workerEntry of workerEntries) {
      const res = await Bun.build({
        entrypoints: [workerEntry],
        root: srcDir,
        outdir,
        target: 'bun',
        sourcemap: 'none',
        plugins: [distPlugin],
      });
      if (!res.success) {
        logBuildFailure(`${pkgName} (${basename(workerEntry)})`, res.logs);
      }
    }

    if (Array.isArray(pkgJson.files) && pkgJson.files.includes('LICENSE')) {
      copyFileSync(join(ROOT_DIR, 'LICENSE'), join(pkgPath, 'LICENSE'));
    }
  }

  for (const rel of new Bun.Glob('**/*.js.map').scanSync({
    cwd: PACKAGES_DIR,
  })) {
    if (rel.includes('node_modules/')) continue;
    try {
      unlinkSync(join(PACKAGES_DIR, rel));
    } catch {}
  }

  await buildTests(distPlugin);

  log.info('All packages and test bundles built successfully.');
}

/**
 * Compiles all test suites into tests/dist/ in-process via `Bun.build` +
 * a workspace dist resolver `BunPlugin` (never duplicates `src/` alongside `dist/`).
 */
async function buildTests(distPlugin: BunPlugin) {
  const TESTS_DIR = join(ROOT_DIR, 'tests');
  const DIST_TESTS_DIR = join(TESTS_DIR, 'dist');
  if (!existsSync(TESTS_DIR)) return;

  log.info('Building test suites into tests/dist/...');

  function copyFixtures(srcDir: string, destDir: string) {
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const srcPath = join(srcDir, entry.name);
      const destPath = join(destDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'fixtures') {
          mkdirSync(destPath, { recursive: true });
          cpSync(srcPath, destPath, { recursive: true });
        } else if (entry.name !== 'dist' && entry.name !== 'node_modules') {
          copyFixtures(srcPath, destPath);
        }
      }
    }
  }
  copyFixtures(TESTS_DIR, DIST_TESTS_DIR);

  const setupPath = join(TESTS_DIR, 'setup.ts');
  if (existsSync(setupPath)) {
    const res = await Bun.build({
      entrypoints: [setupPath],
      root: TESTS_DIR,
      outdir: DIST_TESTS_DIR,
      target: 'bun',
      sourcemap: 'none',
      plugins: [distPlugin],
    });
    if (!res.success) {
      logBuildFailure('tests/setup.ts', res.logs);
    }
  }

  const testFiles = Array.from(
    new Bun.Glob('**/*.test.ts').scanSync({ cwd: TESTS_DIR }),
  )
    .filter((rel) => !rel.startsWith('dist/') && !rel.includes('node_modules/'))
    .map((rel) => join(TESTS_DIR, rel));

  if (testFiles.length > 0) {
    const res = await Bun.build({
      entrypoints: testFiles,
      root: TESTS_DIR,
      outdir: DIST_TESTS_DIR,
      target: 'bun',
      sourcemap: 'none',
      plugins: [distPlugin],
    });
    if (!res.success) {
      logBuildFailure('test suites', res.logs);
    }
  }
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
