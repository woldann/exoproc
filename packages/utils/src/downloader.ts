import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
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
  return createHash(algorithm).update(readFileSync(filePath)).digest('hex');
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
): Promise<void> {
  const response = await fetch(url);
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

function runDownloadSubprocess(
  bin: string,
  args: string[],
  destPath: string,
): boolean {
  try {
    const res = spawnSync(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    });
    return (
      res.status === 0 && existsSync(destPath) && statSync(destPath).size > 0
    );
  } catch {
    return false;
  }
}

export function downloadFileSync(url: string, destPath: string): void {
  ensureParentDir(destPath);
  const dlScript = `fetch(${JSON.stringify(url)}).then(r=>{if(!r.ok)process.exit(1);return r.arrayBuffer()}).then(ab=>{require('node:fs').writeFileSync(${JSON.stringify(destPath)},Buffer.from(ab));process.exit(0)}).catch(()=>process.exit(1))`;

  const execPath = process.execPath;
  if (execPath) {
    const base = basename(execPath).toLowerCase();
    const args =
      base.includes('node') || base.includes('bun')
        ? ['-e', dlScript]
        : ['__internal_download', url, destPath];
    if (runDownloadSubprocess(execPath, args, destPath)) return;
  }

  for (const bin of ['bun', 'node']) {
    if (runDownloadSubprocess(bin, ['-e', dlScript], destPath)) return;
  }

  try {
    execSync(`curl -fsSL -o "${destPath}" "${url}"`, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    });
    if (existsSync(destPath) && statSync(destPath).size > 0) return;
  } catch {
    // Fall through to error
  }

  throw new Error(`Synchronous download failed for ${url}`);
}

interface ZipCentralEntry {
  readonly fileName: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly localHeaderOffset: number;
}

function parseZipEntries(zipBuf: Buffer, zipPath: string): ZipCentralEntry[] {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 22 - 65535);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error(`Invalid ZIP archive ${zipPath}: EOCD record not found`);
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const entries: ZipCentralEntry[] = [];
  let offset = cdOffset;

  for (let i = 0; i < totalEntries && offset + 46 <= zipBuf.length; i++) {
    if (zipBuf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(
        `Corrupt ZIP archive ${zipPath}: bad Central Directory signature at ${offset}`,
      );
    }
    const method = zipBuf.readUInt16LE(offset + 10);
    const compressedSize = zipBuf.readUInt32LE(offset + 20);
    const fileNameLen = zipBuf.readUInt16LE(offset + 28);
    const extraLen = zipBuf.readUInt16LE(offset + 30);
    const commentLen = zipBuf.readUInt16LE(offset + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(offset + 42);
    const fileName = zipBuf.toString(
      'utf8',
      offset + 46,
      offset + 46 + fileNameLen,
    );
    offset += 46 + fileNameLen + extraLen + commentLen;
    entries.push({ fileName, method, compressedSize, localHeaderOffset });
  }
  return entries;
}

function readZipEntryData(
  zipBuf: Buffer,
  zipPath: string,
  entry: ZipCentralEntry,
): Buffer {
  const lh = entry.localHeaderOffset;
  if (lh + 30 > zipBuf.length || zipBuf.readUInt32LE(lh) !== 0x04034b50) {
    throw new Error(`Corrupt ZIP archive ${zipPath}: invalid local header`);
  }
  const dataOffset =
    lh + 30 + zipBuf.readUInt16LE(lh + 26) + zipBuf.readUInt16LE(lh + 28);
  if (dataOffset + entry.compressedSize > zipBuf.length) {
    throw new Error(`Corrupt ZIP archive ${zipPath}: truncated entry data`);
  }
  const slice = zipBuf.subarray(dataOffset, dataOffset + entry.compressedSize);
  if (entry.method === 0) return slice;
  if (entry.method === 8) return inflateRawSync(slice);
  throw new Error(
    `Unsupported ZIP compression method ${entry.method} for ${entry.fileName}`,
  );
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

export async function extractEntryFromZip(
  zipPath: string,
  destFile: string,
  entryName: string,
): Promise<void> {
  ensureParentDir(destFile);
  const files = await new Bun.Archive(Bun.file(zipPath)).files();
  for (const [fileName, file] of files) {
    if (matchesZipEntry(fileName, entryName)) {
      await Bun.write(destFile, file);
      return;
    }
  }
  throw new Error(`Could not find ${entryName} in archive ${zipPath}`);
}

export function extractEntryFromZipSync(
  zipPath: string,
  destFile: string,
  entryName: string,
): void {
  ensureParentDir(destFile);
  const zipBuf = readFileSync(zipPath);
  for (const entry of parseZipEntries(zipBuf, zipPath)) {
    if (matchesZipEntry(entry.fileName, entryName)) {
      writeFileSync(destFile, readZipEntryData(zipBuf, zipPath, entry));
      return;
    }
  }
  throw new Error(`Could not find ${entryName} in archive ${zipPath}`);
}

export async function extractAllFromZip(
  zipPath: string,
  destDir: string,
): Promise<void> {
  const root = resolve(destDir);
  const sep = root.includes('\\') ? '\\' : '/';
  mkdirSync(root, { recursive: true });
  const files = await new Bun.Archive(Bun.file(zipPath)).files();
  for (const [entryName, file] of files) {
    if (entryName.endsWith('/') || entryName.endsWith('\\')) continue;
    const targetPath = resolve(root, entryName);
    if (targetPath !== root && !targetPath.startsWith(root + sep)) {
      throw new Error(`Unsafe ZIP entry path: ${entryName}`);
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    await Bun.write(targetPath, file);
  }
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
  const tempDir = join(
    tmpdir(),
    `exoproc-dep-${randomBytes(6).toString('hex')}`,
  );
  mkdirSync(tempDir, { recursive: true });

  try {
    options.onProgress?.(`Fetching ${dep.name} into ${cacheDest}`);
    if (dep.extractFromZip || dep.extractAll) {
      const tempZip = join(tempDir, `${randomBytes(6).toString('hex')}.zip`);
      await downloadFile(dep.url, tempZip);
      if (dep.extractFromZip) {
        await extractEntryFromZip(tempZip, cacheDest, dep.extractFromZip);
      } else {
        await extractAllFromZip(tempZip, cacheDest);
      }
    } else {
      await downloadFile(dep.url, cacheDest);
    }

    if (!verifyChecksum(cacheDest, dep)) {
      await rm(cacheDest, { force: true });
      throw new Error(`Checksum verification failed for ${dep.name}`);
    }

    copyToPackageTarget(cacheDest, dep, packageDir);
    return cacheDest;
  } finally {
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function resolveOrDownloadDepSync(
  dep: PackageDep,
  packageDir?: string,
  options: DownloadOptions = {},
): string {
  if (!options.force) {
    const existing = resolveDepPath(dep, packageDir);
    if (existing) return existing;
  }

  const cacheDest = join(getDepsCacheDir(), basename(dep.target));
  const tempDir = join(
    tmpdir(),
    `exoproc-dep-sync-${randomBytes(6).toString('hex')}`,
  );
  mkdirSync(tempDir, { recursive: true });

  try {
    options.onProgress?.(`Fetching ${dep.name} into ${cacheDest}`);
    if (dep.extractFromZip) {
      const tempZip = join(tempDir, `${randomBytes(6).toString('hex')}.zip`);
      downloadFileSync(dep.url, tempZip);
      extractEntryFromZipSync(tempZip, cacheDest, dep.extractFromZip);
    } else {
      downloadFileSync(dep.url, cacheDest);
    }

    if (!verifyChecksum(cacheDest, dep)) {
      rmSync(cacheDest, { force: true });
      throw new Error(`Checksum verification failed for ${dep.name}`);
    }

    copyToPackageTarget(cacheDest, dep, packageDir);
    return cacheDest;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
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
    const cwd = process.cwd();
    for (const dir of [
      join(cwd, 'packages/capstone/core/deps'),
      join(cwd, 'packages/exoproc/dist/deps'),
      join(cwd, 'packages/exoproc/dist'),
      join(cwd, 'deps'),
    ]) {
      const candidate = join(dir, filename);
      if (existsSync(candidate)) {
        foundPath = candidate;
        source = 'local';
        break;
      }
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
