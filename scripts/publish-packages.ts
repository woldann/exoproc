import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { log } from './logger.js';

interface PublishPkg {
  name: string;
  version: string;
  dir: string;
  deps: string[];
}

const rootDir = resolve(import.meta.dir, '..');

function discoverPublicPackages(): PublishPkg[] {
  const packages: PublishPkg[] = [];

  function scan(dir: string) {
    if (!existsSync(dir)) return;
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      const json = JSON.parse(readFileSync(pkgPath, 'utf-8'));
      if (!json.private && json.name && json.version) {
        const deps = Object.keys({
          ...(json.dependencies ?? {}),
          ...(json.optionalDependencies ?? {}),
          ...(json.peerDependencies ?? {}),
        });
        packages.push({
          name: json.name,
          version: json.version,
          dir,
          deps,
        });
      }
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        entry.name !== 'node_modules' &&
        entry.name !== 'dist'
      ) {
        scan(join(dir, entry.name));
      }
    }
  }

  scan(join(rootDir, 'packages'));
  return packages;
}

function topoSort(packages: PublishPkg[]): PublishPkg[] {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const sorted: PublishPkg[] = [];

  function visit(pkg: PublishPkg) {
    if (visited.has(pkg.name)) return;
    if (visiting.has(pkg.name)) {
      throw new Error(`Circular workspace dependency detected at ${pkg.name}`);
    }
    visiting.add(pkg.name);
    for (const dep of pkg.deps) {
      const target = byName.get(dep);
      if (target) visit(target);
    }
    visiting.delete(pkg.name);
    visited.add(pkg.name);
    sorted.push(pkg);
  }

  for (const pkg of packages) visit(pkg);
  return sorted;
}

async function isPublished(name: string, version: string): Promise<boolean> {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const res = await fetch(url, {
    headers: { Accept: 'application/vnd.npm.install-v1+json' },
  });
  if (res.status === 200) return true;
  if (res.status === 404) return false;
  throw new Error(
    `Unexpected npm registry status ${res.status} for ${name}@${version}`,
  );
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const packages = topoSort(discoverPublicPackages());

  log.section(`Publish Workspace Packages${dryRun ? ' (dry-run)' : ''}`);
  log.info(`Discovered ${packages.length} public workspace packages.`);

  let published = 0;
  let skipped = 0;

  for (const pkg of packages) {
    const already = await isPublished(pkg.name, pkg.version);
    if (already) {
      log.info(`skip ${pkg.name}@${pkg.version} (already on npm)`);
      skipped++;
      continue;
    }

    log.info(`publishing ${pkg.name}@${pkg.version}...`);
    const cmd = ['bun', 'publish', '--access', 'public'];
    if (dryRun) cmd.push('--dry-run');

    const res = Bun.spawnSync(cmd, {
      cwd: pkg.dir,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `bun publish failed for ${pkg.name}@${pkg.version} (exit ${res.exitCode})`,
      );
    }
    published++;
  }

  log.done(
    `Done: ${published} ${dryRun ? 'would publish' : 'published'}, ${skipped} already up to date.`,
  );
}

main().catch((err) => {
  log.fail(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
