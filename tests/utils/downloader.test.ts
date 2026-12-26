import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  getDepsCacheDir,
  resolveDepPath,
  findWorkspaceDepsConfigs,
  inspectDepChecksum,
  inspectAllDeps,
  downloadFileSync,
  extractEntryFromZip,
  extractEntryFromZipSync,
  extractAllFromZip,
  STANDARD_EXOPROC_DEPS,
  type PackageDep,
} from '../../packages/utils/dist/index.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';

function buildTestZip(
  entries: Array<{ name: string; data: Buffer; compress?: boolean }>,
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.compress ? 8 : 0;
    const crc = Bun.hash.crc32(entry.data) >>> 0;
    const payload = entry.compress ? deflateRawSync(entry.data) : entry.data;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, cdBuf, eocd]);
}

describe('exoproc-utils downloader', () => {
  it('returns valid deps cache directory', () => {
    const cacheDir = getDepsCacheDir();
    assert.ok(typeof cacheDir === 'string');
    assert.ok(cacheDir.length > 0);
  });

  it('locates workspace deps configs', () => {
    const configs = findWorkspaceDepsConfigs(process.cwd());
    assert.ok(Array.isArray(configs));
    assert.ok(configs.length >= 1, 'Should find at least capstone deps.json');

    const names = configs.map((c) => c.packageName);
    assert.ok(
      names.includes('bun-capstone') ||
        names.some((n) => n?.includes('capstone')),
    );
  });

  it('resolves existing cached or local dependency path', () => {
    const fakeDep: PackageDep = {
      name: 'Test Dep',
      url: 'https://example.com/fake.bin',
      target: 'fake.bin',
    };
    const resolved = resolveDepPath(fakeDep, process.cwd());
    // Since fake.bin does not exist, resolveDepPath should return null
    assert.equal(resolved, null);
  });

  it('inspects dependency checksums and detects mismatches or verified state', () => {
    const results = inspectAllDeps(process.cwd());
    assert.ok(Array.isArray(results));
    assert.ok(results.length >= 1, 'Must inspect at least capstone dep');

    for (const res of results) {
      assert.ok(res.name);
      assert.ok(res.filename);
      assert.ok(['verified', 'mismatch', 'not_cached'].includes(res.status));
      if (res.status === 'verified') {
        assert.ok(res.resolvedPath);
        assert.ok(res.actualSha1 || res.actualSha256);
      }
    }
  });

  it('detects checksum mismatch when expected hash does not match', () => {
    // If a dep points to an existing file but has an incorrect sha1
    const capstoneDep: PackageDep = {
      ...STANDARD_EXOPROC_DEPS[0]!,
      sha1: '0000000000000000000000000000000000000000', // invalid sha
    };
    const inspected = inspectDepChecksum(capstoneDep);
    if (inspected.resolvedPath) {
      assert.equal(inspected.status, 'mismatch');
      assert.ok(inspected.error?.includes('mismatch'));
    }
  });

  it('extracts stored and deflated zip entries and blocks zip-slip paths', async () => {
    const id = randomBytes(4).toString('hex');
    const zipPath = join(tmpdir(), `exoproc-test-${id}.zip`);
    const outFile = join(tmpdir(), `exoproc-entry-${id}.bin`);
    const outAsync = join(tmpdir(), `exoproc-async-${id}.txt`);
    const outDir = join(tmpdir(), `exoproc-all-${id}`);
    const slipZip = join(tmpdir(), `exoproc-slip-${id}.zip`);

    const storedData = Buffer.from('hello-stored-zip', 'utf8');
    const deflatedData = Buffer.from('exoproc-zlib-'.repeat(200), 'utf8');

    try {
      writeFileSync(
        zipPath,
        buildTestZip([
          { name: 'dir/stored.bin', data: storedData, compress: false },
          {
            name: 'dir/nested/deflated.txt',
            data: deflatedData,
            compress: true,
          },
        ]),
      );

      extractEntryFromZipSync(zipPath, outFile, 'stored.bin');
      assert.deepEqual(readFileSync(outFile), storedData);

      await extractEntryFromZip(zipPath, outAsync, 'dir/nested/deflated.txt');
      assert.deepEqual(readFileSync(outAsync), deflatedData);

      await extractAllFromZip(zipPath, outDir);
      assert.deepEqual(
        readFileSync(join(outDir, 'dir/stored.bin')),
        storedData,
      );
      assert.deepEqual(
        readFileSync(join(outDir, 'dir/nested/deflated.txt')),
        deflatedData,
      );

      writeFileSync(
        slipZip,
        buildTestZip([{ name: '../escape.txt', data: Buffer.from('nope') }]),
      );
      await extractAllFromZip(slipZip, outDir);
      assert.equal(existsSync(join(tmpdir(), 'escape.txt')), false);
    } finally {
      rmSync(zipPath, { force: true });
      rmSync(outFile, { force: true });
      rmSync(outAsync, { force: true });
      rmSync(slipZip, { force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('downloads files synchronously via native runtime process', () => {
    const testDest = join(
      tmpdir(),
      `test-sync-dl-${randomBytes(4).toString('hex')}.json`,
    );
    try {
      downloadFileSync(
        'https://raw.githubusercontent.com/woldann/exoproc/main/package.json',
        testDest,
      );
      assert.ok(existsSync(testDest));
      assert.ok(statSync(testDest).size > 10);
    } finally {
      rmSync(testDest, { force: true });
    }
  });
});
