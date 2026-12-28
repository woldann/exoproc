import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { getCacheDir } from './cache.js';

export interface PackageDep {
  name: string;
  version?: string;
  url: string;
  target: string;
  sha1?: string;
  sha256?: string;
  extractFromZip?: string;
  extractAll?: boolean;
}

export interface PackageDepsConfig {
  dependencies: PackageDep[];
}

export interface DownloadResult {
  name: string;
  target: string;
  status: 'skipped' | 'downloaded' | 'failed';
  error?: Error;
  message?: string;
}

export interface DownloadOptions {
  force?: boolean;
  silent?: boolean;
  useCache?: boolean;
  onProgress?: (message: string) => void;
}

export interface DepCheckResult {
  name: string;
  target: string;
  filename: string;
  resolvedPath?: string;
  source: 'cache' | 'local' | 'missing';
  expectedSha1?: string;
  actualSha1?: string;
  expectedSha256?: string;
  actualSha256?: string;
  status: 'verified' | 'mismatch' | 'not_cached';
  error?: string;
}

export const STANDARD_EXOPROC_DEPS: PackageDep[] = [
  {
    name: 'Capstone 4.0.2 (Windows x64)',
    version: '4.0.2',
    url: 'https://github.com/capstone-engine/capstone/releases/download/4.0.2/capstone-4.0.2-win64.zip',
    target: 'deps/capstone.dll',
    extractFromZip: 'capstone.dll',
    sha1: 'c87eb26c07bb923b6a04da3cbc31b49f64c0c59a',
    sha256: 'f03321188a1615d044314b1183dcd9a7ffda09286c31c369d109165d4892dcbb',
  },
];

export function getDepsCacheDir(): string {
  return getCacheDir('deps');
}

export function computeHash(
  filePath: string,
  algorithm: 'sha1' | 'sha256' = 'sha1',
): string {
  return new Bun.CryptoHasher(algorithm)
    .update(readFileSync(filePath))
    .digest('hex');
}

export function verifyChecksum(
  filePath: string,
  dep: { sha1?: string; sha256?: string },
): boolean {
  if (!existsSync(filePath)) return false;
  try {
    if (
      dep.sha1 &&
      computeHash(filePath, 'sha1').toLowerCase() !== dep.sha1.toLowerCase()
    ) {
      return false;
    }
    if (
      dep.sha256 &&
      computeHash(filePath, 'sha256').toLowerCase() !== dep.sha256.toLowerCase()
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function ensureParentDir(filePath: string): void {
  const dir = dirname(filePath);
  if (dir && dir !== '.' && !existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function copyToPackageTarget(
  cacheDest: string,
  dep: PackageDep,
  packageDir?: string,
): void {
  if (!packageDir) return;
  const localTarget = isAbsolute(dep.target)
    ? dep.target
    : resolve(packageDir, dep.target);
  if (localTarget === cacheDest) return;
  try {
    ensureParentDir(localTarget);
    copyFileSync(cacheDest, localTarget);
  } catch {
    // Non-fatal: cacheDest remains valid
  }
}

export async function downloadFile(
  url: string,
  destPath: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new Error(
      `Failed to download from ${url}: ${response.status} ${response.statusText}`,
    );
  }
  if (!response.body) {
    throw new Error(`Failed to download from ${url}: Empty response body`);
  }
  ensureParentDir(destPath);
  await Bun.write(destPath, response);
}

export interface ExtractArchiveOptions {
  /** Extract only the entry matching this name/basename directly to `dest`. */
  entryName?: string;
  /** Strip a single shared top-level folder (like `tar --strip-components=1`). */
  stripTopLevel?: boolean;
  /** Only extract files under this subdirectory (after optional top-level strip). */
  subdir?: string;
  /** Clear `dest` directory before extracting when extracting multiple files. */
  force?: boolean;
  /** Source label for error messages. */
  source?: string;
}

export interface DownloadArchiveOptions extends ExtractArchiveOptions {
  sha1?: string;
  sha256?: string;
  fetchImpl?: typeof fetch;
}

function matchesZipEntry(fileName: string, entryName: string): boolean {
  const target = entryName.toLowerCase();
  const targetBase = basename(entryName).toLowerCase();
  const lower = fileName.toLowerCase();
  return (
    lower === target ||
    basename(fileName).toLowerCase() === targetBase ||
    lower.endsWith(`/${target}`) ||
    lower.endsWith(`\\${target}`)
  );
}

export function isSafeChildPath(root: string, targetPath: string): boolean {
  const base = resolve(root);
  const target = resolve(targetPath);
  const sep = base.includes('\\') ? '\\' : '/';
  return target === base || target.startsWith(base + sep);
}

/**
 * Resolves a git shorthand spec (`gh:owner/repo[/subdir][#ref]`, `gitlab:...`, `bitbucket:...`)
 * into a downloadable tarball URL and optional subdirectory.
 */
export function resolveGitTarball(spec: string): {
  url: string;
  subdir: string;
} {
  const hashIdx = spec.indexOf('#');
  const rawBase = hashIdx >= 0 ? spec.slice(0, hashIdx) : spec;
  const ref = hashIdx >= 0 ? spec.slice(hashIdx + 1) || 'HEAD' : 'HEAD';
  const match = rawBase.match(/^(gh|github|gitlab|bitbucket):(.+)$/i);
  if (!match) {
    throw new Error(
      `Unsupported git spec "${spec}". Use gh:owner/repo[/subdir][#ref], gitlab:owner/repo, or bitbucket:owner/repo.`,
    );
  }
  const provider = match[1]!.toLowerCase();
  const parts = match[2]!.split('/').filter(Boolean);
  if (parts.length < 2) {
    throw new Error(`Invalid git spec "${spec}": expected owner/repo.`);
  }
  const [owner, repo, ...subParts] = parts;
  const subdir = subParts.join('/');
  const encodedRef = encodeURIComponent(ref);
  if (provider === 'gitlab') {
    return {
      url: `https://gitlab.com/${owner}/${repo}/-/archive/${encodedRef}/${repo}-${encodedRef}.tar.gz`,
      subdir,
    };
  }
  if (provider === 'bitbucket') {
    return {
      url: `https://bitbucket.org/${owner}/${repo}/get/${encodedRef}.tar.gz`,
      subdir,
    };
  }
  return {
    url: `https://codeload.github.com/${owner}/${repo}/tar.gz/${encodedRef}`,
    subdir,
  };
}

/**
 * Extracts a ZIP or tar.gz archive (from a file path or in-memory bytes) using `Bun.Archive`.
 * Blocks path-traversal entries and optionally strips a shared top-level directory or subdir.
 */
export async function extractArchive(
  input: string | Uint8Array,
  dest: string,
  options: ExtractArchiveOptions = {},
): Promise<void> {
  const sourceLabel =
    options.source ?? (typeof input === 'string' ? input : 'archive');
  const archive = new Bun.Archive(
    typeof input === 'string' ? Bun.file(input) : input,
  );
  const entries = Array.from((await archive.files()).entries());

  if (options.entryName) {
    ensureParentDir(dest);
    for (const [fileName, file] of entries) {
      if (matchesZipEntry(fileName, options.entryName)) {
        await Bun.write(dest, file);
        return;
      }
    }
    throw new Error(
      `Could not find ${options.entryName} in archive ${sourceLabel}`,
    );
  }

  const root = resolve(dest);
  if (options.force && existsSync(root)) {
    await rm(root, { recursive: true, force: true });
  }
  mkdirSync(root, { recursive: true });

  let stripPrefix = '';
  if (options.stripTopLevel && entries.length > 0) {
    const firstSegs = entries.map(([name]) => {
      const normalized = name.replace(/^\.\//, '').replace(/\\/g, '/');
      const idx = normalized.indexOf('/');
      return idx > 0 ? normalized.slice(0, idx + 1) : '';
    });
    const candidate = firstSegs[0] ?? '';
    if (candidate && firstSegs.every((seg) => seg === candidate)) {
      stripPrefix = candidate;
    }
  }

  const subPrefix = options.subdir
    ? `${options.subdir.replace(/^\/+|\/+$/g, '').replace(/\\/g, '/')}/`
    : '';

  for (const [rawName, file] of entries) {
    const normalized = rawName.replace(/^\.\//, '').replace(/\\/g, '/');
    let relPath =
      stripPrefix && normalized.startsWith(stripPrefix)
        ? normalized.slice(stripPrefix.length)
        : normalized;
    if (subPrefix) {
      if (!relPath.startsWith(subPrefix)) continue;
      relPath = relPath.slice(subPrefix.length);
    }
    if (!relPath || relPath.endsWith('/')) continue;

    const targetPath = resolve(root, relPath);
    if (!isSafeChildPath(root, targetPath)) {
      throw new Error(
        `Unsafe archive entry path "${rawName}" in "${sourceLabel}"`,
      );
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    await Bun.write(targetPath, file);
  }
}

/**
 * Downloads an archive (ZIP or tar.gz), optionally verifies SHA-1 / SHA-256,
 * and extracts it into `dest` via `extractArchive`.
 */
export async function downloadAndExtractArchive(
  url: string,
  dest: string,
  options: DownloadArchiveOptions = {},
): Promise<{ dir: string; sha256: string }> {
  const fetcher = options.fetchImpl ?? fetch;
  const res = await fetcher(url);
  if (!res.ok) {
    throw new Error(
      `Failed to download archive "${url}": HTTP ${res.status} ${res.statusText}`,
    );
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const actualSha256 = new Bun.CryptoHasher('sha256')
    .update(bytes)
    .digest('hex');

  if (
    options.sha1 &&
    new Bun.CryptoHasher('sha1').update(bytes).digest('hex') !==
      options.sha1.trim().toLowerCase()
  ) {
    throw new Error(`SHA-1 mismatch for "${url}"`);
  }
  if (options.sha256 && actualSha256 !== options.sha256.trim().toLowerCase()) {
    throw new Error(
      `SHA-256 mismatch for "${url}": expected ${options.sha256.trim().toLowerCase()}, got ${actualSha256}`,
    );
  }

  await extractArchive(bytes, dest, { ...options, source: url });
  return { dir: dest, sha256: actualSha256 };
}

export async function extractEntryFromZip(
  zipPath: string,
  destFile: string,
  entryName: string,
): Promise<void> {
  return extractArchive(zipPath, destFile, { entryName });
}

export async function extractAllFromZip(
  zipPath: string,
  destDir: string,
): Promise<void> {
  return extractArchive(zipPath, destDir);
}

export function resolveDepPath(
  dep: PackageDep,
  packageDir?: string,
): string | null {
  if (packageDir) {
    const localTarget = isAbsolute(dep.target)
      ? dep.target
      : resolve(packageDir, dep.target);
    if (verifyChecksum(localTarget, dep)) return localTarget;
  }
  const cachedPath = join(getDepsCacheDir(), basename(dep.target));
  return verifyChecksum(cachedPath, dep) ? cachedPath : null;
}

export async function resolveOrDownloadDep(
  dep: PackageDep,
  packageDir?: string,
  options: DownloadOptions = {},
): Promise<string> {
  if (!options.force) {
    const existing = resolveDepPath(dep, packageDir);
    if (existing) return existing;
  }

  const cacheDest = join(getDepsCacheDir(), basename(dep.target));
  options.onProgress?.(`Fetching ${dep.name} into ${cacheDest}`);

  if (dep.extractFromZip || dep.extractAll) {
    await downloadAndExtractArchive(dep.url, cacheDest, {
      entryName: dep.extractFromZip,
    });
  } else {
    await downloadFile(dep.url, cacheDest);
  }

  if (!verifyChecksum(cacheDest, dep)) {
    await rm(cacheDest, { force: true });
    throw new Error(`Checksum verification failed for ${dep.name}`);
  }

  copyToPackageTarget(cacheDest, dep, packageDir);
  return cacheDest;
}

export async function downloadPackageDeps(
  packageDir: string,
  configOrFile?: string | PackageDepsConfig,
  options: DownloadOptions = {},
): Promise<DownloadResult[]> {
  let config: PackageDepsConfig;
  if (!configOrFile) {
    const found = ['deps.json', 'exoproc-deps.json']
      .map((name) => join(packageDir, name))
      .find((p) => existsSync(p));
    if (!found) return [];
    config = JSON.parse(readFileSync(found, 'utf-8'));
  } else if (typeof configOrFile === 'string') {
    const resolvedPath = isAbsolute(configOrFile)
      ? configOrFile
      : join(packageDir, configOrFile);
    if (!existsSync(resolvedPath)) {
      throw new Error(`Deps config file not found at: ${resolvedPath}`);
    }
    config = JSON.parse(readFileSync(resolvedPath, 'utf-8'));
  } else {
    config = configOrFile;
  }

  const results: DownloadResult[] = [];
  for (const dep of config.dependencies) {
    const target = await resolveOrDownloadDep(dep, packageDir, options);
    results.push({
      name: dep.name,
      target,
      status: 'downloaded',
      message: 'Cached and verified',
    });
  }
  return results;
}

export function findWorkspaceDepsConfigs(
  workspaceRoot: string,
): { packageDir: string; configPath: string; packageName?: string }[] {
  const packagesDir = join(workspaceRoot, 'packages');
  if (!existsSync(packagesDir)) return [];

  const found: {
    packageDir: string;
    configPath: string;
    packageName?: string;
  }[] = [];

  const walk = (dir: string): void => {
    for (const name of ['deps.json', 'exoproc-deps.json']) {
      const configPath = join(dir, name);
      if (existsSync(configPath)) {
        let packageName: string | undefined;
        const pkgJson = join(dir, 'package.json');
        if (existsSync(pkgJson)) {
          try {
            packageName = JSON.parse(readFileSync(pkgJson, 'utf-8')).name;
          } catch {
            // Ignore malformed package.json
          }
        }
        found.push({ packageDir: dir, configPath, packageName });
        break;
      }
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        entry.name !== 'node_modules' &&
        entry.name !== 'dist'
      ) {
        walk(join(dir, entry.name));
      }
    }
  };

  walk(packagesDir);
  return found;
}

export async function downloadAllWorkspaceDeps(
  workspaceRoot: string,
  options: DownloadOptions = {},
): Promise<Map<string, DownloadResult[]>> {
  const results = new Map<string, DownloadResult[]>();
  for (const cfg of findWorkspaceDepsConfigs(workspaceRoot)) {
    const title = cfg.packageName || basename(cfg.packageDir);
    const pkgResults = await downloadPackageDeps(
      cfg.packageDir,
      cfg.configPath,
      options,
    );
    results.set(title, pkgResults);
  }
  return results;
}

export function inspectDepChecksum(
  dep: PackageDep,
  packageDir?: string,
): DepCheckResult {
  const filename = basename(dep.target);
  let foundPath: string | null = null;
  let source: 'cache' | 'local' | 'missing' = 'missing';

  if (packageDir) {
    const localTarget = isAbsolute(dep.target)
      ? dep.target
      : resolve(packageDir, dep.target);
    if (existsSync(localTarget)) {
      foundPath = localTarget;
      source = 'local';
    }
  }

  if (!foundPath) {
    const cachedPath = join(getDepsCacheDir(), filename);
    if (existsSync(cachedPath)) {
      foundPath = cachedPath;
      source = 'cache';
    }
  }

  if (!foundPath) {
    return {
      name: dep.name,
      target: dep.target,
      filename,
      source: 'missing',
      status: 'not_cached',
      expectedSha1: dep.sha1,
      expectedSha256: dep.sha256,
    };
  }

  let actualSha1: string | undefined;
  let actualSha256: string | undefined;
  try {
    actualSha1 = computeHash(foundPath, 'sha1');
    if (dep.sha256) actualSha256 = computeHash(foundPath, 'sha256');
  } catch (err) {
    return {
      name: dep.name,
      target: dep.target,
      filename,
      resolvedPath: foundPath,
      source,
      status: 'mismatch',
      expectedSha1: dep.sha1,
      expectedSha256: dep.sha256,
      error: `Failed to compute hash: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let error: string | undefined;
  if (
    dep.sha1 &&
    actualSha1 &&
    actualSha1.toLowerCase() !== dep.sha1.toLowerCase()
  ) {
    error = `SHA-1 mismatch: expected ${dep.sha1}, got ${actualSha1}`;
  } else if (
    dep.sha256 &&
    actualSha256 &&
    actualSha256.toLowerCase() !== dep.sha256.toLowerCase()
  ) {
    error = `SHA-256 mismatch: expected ${dep.sha256}, got ${actualSha256}`;
  }

  return {
    name: dep.name,
    target: dep.target,
    filename,
    resolvedPath: foundPath,
    source,
    expectedSha1: dep.sha1,
    actualSha1,
    expectedSha256: dep.sha256,
    actualSha256,
    status: error ? 'mismatch' : 'verified',
    error,
  };
}

export function inspectAllDeps(workspaceRoot?: string): DepCheckResult[] {
  const root = workspaceRoot || process.cwd();
  const results: DepCheckResult[] = [];
  const seen = new Set<string>();

  for (const cfg of findWorkspaceDepsConfigs(root)) {
    try {
      const content = JSON.parse(readFileSync(cfg.configPath, 'utf-8'));
      if (Array.isArray(content.dependencies)) {
        for (const dep of content.dependencies) {
          const res = inspectDepChecksum(dep, cfg.packageDir);
          results.push(res);
          seen.add(res.filename.toLowerCase());
        }
      }
    } catch {
      // Ignore unreadable deps config
    }
  }

  for (const stdDep of STANDARD_EXOPROC_DEPS) {
    if (!seen.has(basename(stdDep.target).toLowerCase())) {
      results.push(inspectDepChecksum(stdDep));
    }
  }

  return results;
}
