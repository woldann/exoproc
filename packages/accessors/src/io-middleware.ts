import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type AddressLike,
  InittableMiddlewareAccessor,
  isModuleLoadedInProcess,
  isModuleLoadedInProcessSync,
  MsvcrtImpl,
  MsvcrtLibrary,
  resolveAddress,
} from 'bun-xffi';

export abstract class MsvcrtDependentMiddlewareAccessor extends InittableMiddlewareAccessor {
  protected async onInit(): Promise<void> {
    if (this.isLocal) return;
    const msvcrtBase = MsvcrtLibrary.baseAddress;
    const isMsvcrtLoaded = await isModuleLoadedInProcess(this.root, msvcrtBase);
    if (!isMsvcrtLoaded) {
      throw new Error('Target process does not have msvcrt.dll loaded.');
    }
  }

  protected onInitSync(): void {
    if (this.isLocal) return;
    const msvcrtBase = MsvcrtLibrary.baseAddress;
    const isMsvcrtLoaded = isModuleLoadedInProcessSync(this.root, msvcrtBase);
    if (!isMsvcrtLoaded) {
      throw new Error('Target process does not have msvcrt.dll loaded.');
    }
  }
}

/**
 * Middleware Accessor that redirects write operations to run inside the target process's context
 * by executing msvcrt!memset calls. This is useful to optimize in-process memory initialization and avoid cross-process handle locks.
 * It optimizes writes by scanning the buffer for contiguous identical byte blocks
 * and writing them with a single memset call.
 */
export class MemsetWriteAccessor extends MsvcrtDependentMiddlewareAccessor {
  private _isExecuting = false;

  /**
   * Shared by writeAfterInit()/writeAfterInitSync() -- pure run-length scan
   * over the buffer, no I/O, so no need for two copies.
   */
  private static computeRuns(
    buffer: Buffer,
  ): { startOffset: number; value: number; count: number }[] {
    const runs: { startOffset: number; value: number; count: number }[] = [];
    let i = 0;
    while (i < buffer.length) {
      const val = buffer[i];
      if (val === undefined) break;
      let runLength = 1;
      while (i + runLength < buffer.length && buffer[i + runLength] === val) {
        runLength++;
      }
      runs.push({ startOffset: i, value: val, count: runLength });
      i += runLength;
    }
    return runs;
  }

  override async writeAfterInit(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    if (this.isInitializing || this._isExecuting) {
      return super.writeAfterInit(address, data, offset);
    }
    this._isExecuting = true;
    try {
      const baseAddress = resolveAddress(address) + offset;
      const buffer = data instanceof Buffer ? data : Buffer.from(data);
      const runs = MemsetWriteAccessor.computeRuns(buffer);
      let totalWritten = 0;
      for (const run of runs) {
        const targetAddr = baseAddress + run.startOffset;
        await this.root.call(
          MsvcrtImpl.memset,
          targetAddr,
          run.value,
          run.count,
        );
        totalWritten += run.count;
      }
      return totalWritten;
    } finally {
      this._isExecuting = false;
    }
  }

  override writeAfterInitSync(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): number {
    if (this.isInitializingSync || this._isExecuting) {
      return super.writeAfterInitSync(address, data, offset);
    }
    this._isExecuting = true;
    try {
      const baseAddress = resolveAddress(address) + offset;
      const buffer = data instanceof Buffer ? data : Buffer.from(data);
      const runs = MemsetWriteAccessor.computeRuns(buffer);
      let totalWritten = 0;
      for (const run of runs) {
        const targetAddr = baseAddress + run.startOffset;
        this.root.callSync(MsvcrtImpl.memset, targetAddr, run.value, run.count);
        totalWritten += run.count;
      }
      return totalWritten;
    } finally {
      this._isExecuting = false;
    }
  }
}

/**
 * Middleware Accessor that reads memory using remote memcmp binary search.
 * This completely avoids ReadProcessMemory, making it extremely low-overhead
 * and independent of any custom machineCode execution.
 */
export class MemcmpReadAccessor extends MsvcrtDependentMiddlewareAccessor {
  private _isExecuting = false;

  override async readAfterInit(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    if (this.isInitializing || this._isExecuting) {
      return super.readAfterInit(address, size, offset);
    }
    this._isExecuting = true;
    const baseAddress = resolveAddress(address) + offset;
    const candidateAddr = Number(resolveAddress(await this.root.alloc(1)));
    const candidateBuf = Buffer.alloc(1);

    try {
      const result = Buffer.alloc(size);

      for (let i = 0; i < size; i++) {
        let low = 0;
        let high = 255;
        let foundByte = 0;

        while (low <= high) {
          const mid = (low + high) >> 1;
          candidateBuf[0] = mid;
          await this.root.write(candidateAddr, candidateBuf);

          const cmp = await this.root.call(
            MsvcrtImpl.memcmp,
            baseAddress + i,
            candidateAddr,
            1,
          );

          const cmpVal = Number(cmp);
          if (cmpVal === 0) {
            foundByte = mid;
            break;
          } else if (cmpVal < 0) {
            high = mid - 1;
          } else {
            low = mid + 1;
          }
        }
        result[i] = foundByte;
      }
      return result;
    } finally {
      this._isExecuting = false;
      await this.root.free(candidateAddr).catch(() => {});
    }
  }

  override readAfterInitSync(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Buffer {
    if (this.isInitializingSync || this._isExecuting) {
      return super.readAfterInitSync(address, size, offset);
    }
    this._isExecuting = true;
    const baseAddress = resolveAddress(address) + offset;
    const candidateAddr = Number(resolveAddress(this.root.allocSync(1)));
    const candidateBuf = Buffer.alloc(1);

    try {
      const result = Buffer.alloc(size);

      for (let i = 0; i < size; i++) {
        let low = 0;
        let high = 255;
        let foundByte = 0;

        while (low <= high) {
          const mid = (low + high) >> 1;
          candidateBuf[0] = mid;
          this.root.writeSync(candidateAddr, candidateBuf);

          const cmp = this.root.callSync(
            MsvcrtImpl.memcmp,
            baseAddress + i,
            candidateAddr,
            1,
          );

          const cmpVal = Number(cmp);
          if (cmpVal === 0) {
            foundByte = mid;
            break;
          } else if (cmpVal < 0) {
            high = mid - 1;
          } else {
            low = mid + 1;
          }
        }
        result[i] = foundByte;
      }
      return result;
    } finally {
      this._isExecuting = false;
      try {
        this.root.freeSync(candidateAddr);
      } catch {
        /* ignore cleanup errors */
      }
    }
  }
}

/**
 * Middleware Accessor that redirects memory reads to transfer via a temporary file,
 * using standard C library calls (fopen, fwrite, fclose) in the target process.
 * This is useful to perform high-volume structured memory extraction through file I/O instead of raw memory streaming.
 */
export class FileTransferReadAccessor extends MsvcrtDependentMiddlewareAccessor {
  // The temp file is opened ONCE (fopen "wb") and the FILE* reused for every
  // transfer. Opening is lazy (first transfer) rather than in onInit: during
  // the init cascade the upper chain isn't ready yet, so a remote fopen/free
  // there triggers nested re-init and deadlocks the redirect thread. By first
  // transfer the chain is fully up. The path/mode buffers are written, fed to
  // fopen and freed immediately -- no per-transfer path re-spelling (the
  // dominant redirection overhead) and no lingering remote buffers. Closed in onDeinit.
  private hFile?: AddressLike;
  private tempFilePath?: string;

  protected override async onInit(): Promise<void> {
    await super.onInit();
    this.tempFilePath = path.join(
      os.tmpdir(),
      `exoproc-read-${randomUUID()}.tmp`,
    );
  }

  protected override onInitSync(): void {
    super.onInitSync();
    this.tempFilePath = path.join(
      os.tmpdir(),
      `exoproc-read-${randomUUID()}.tmp`,
    );
  }

  // Every internal call below goes through `this.backend` (the next stage
  // down the chain), never `this.root` -- `this.root` climbs back to the
  // *top* of the chain and back down through this very accessor, so a plain
  // plumbing write (the fopen path/mode strings) would re-enter
  // readAfterInit()/readAfterInitSync() while it's already running. Routing
  // through `this.backend` only ever moves further down the chain, so it
  // can't loop back into this class (or any class above it) at all --
  // no reentrancy is possible, so no reentrancy flag is needed either.
  private async ensureOpen(): Promise<void> {
    if (this.hFile) return;
    const pathBuf = Buffer.from(this.tempFilePath! + '\0', 'utf8');
    const modeBuf = Buffer.from('wb\0', 'utf8');

    const pathPtr = await this.backend.alloc(pathBuf.length);
    const modePtr = await this.backend.alloc(modeBuf.length);
    await this.backend.write(pathPtr, pathBuf);
    await this.backend.write(modePtr, modeBuf);

    this.hFile = await this.backend.call(MsvcrtImpl.fopen, pathPtr, modePtr);
    // fopen copied the path/mode strings, so the buffers can go right away.
    await this.backend.free(pathPtr).catch(() => {});
    await this.backend.free(modePtr).catch(() => {});

    if (!this.hFile || Number(this.hFile) === 0) {
      this.hFile = undefined;
      throw new Error(
        `fopen failed to open temp file in write mode: ${this.tempFilePath}`,
      );
    }
  }

  private ensureOpenSync(): void {
    if (this.hFile) return;
    const pathBuf = Buffer.from(this.tempFilePath! + '\0', 'utf8');
    const modeBuf = Buffer.from('wb\0', 'utf8');

    const pathPtr = this.backend.allocSync(pathBuf.length);
    const modePtr = this.backend.allocSync(modeBuf.length);
    this.backend.writeSync(pathPtr, pathBuf);
    this.backend.writeSync(modePtr, modeBuf);

    this.hFile = this.backend.callSync(MsvcrtImpl.fopen, pathPtr, modePtr);
    try {
      this.backend.freeSync(pathPtr);
    } catch {
      /* ignore cleanup errors */
    }
    try {
      this.backend.freeSync(modePtr);
    } catch {
      /* ignore cleanup errors */
    }

    if (!this.hFile || Number(this.hFile) === 0) {
      this.hFile = undefined;
      throw new Error(
        `fopen failed to open temp file in write mode: ${this.tempFilePath}`,
      );
    }
  }

  protected override async onDeinit(): Promise<void> {
    // Close via `this.backend` (not `this.root`): during teardown the chain
    // deinits top-down, so `this.root` is already deinitialized here and a
    // root.call would re-init the whole redirect chain via call()'s init guard.
    // `this.backend` is still initialized at onDeinit time (it deinits after us).
    if (this.hFile) {
      await this.backend.call(MsvcrtImpl.fclose, this.hFile).catch(() => {});
      this.hFile = undefined;
    }
    if (this.tempFilePath) {
      try {
        fs.unlinkSync(this.tempFilePath);
      } catch {
        /* ignore cleanup errors */
      }
      this.tempFilePath = undefined;
    }
  }

  protected override onDeinitSync(): void {
    if (this.hFile) {
      try {
        this.backend.callSync(MsvcrtImpl.fclose, this.hFile);
      } catch {
        /* ignore cleanup errors */
      }
      this.hFile = undefined;
    }
    if (this.tempFilePath) {
      try {
        fs.unlinkSync(this.tempFilePath);
      } catch {
        /* ignore cleanup errors */
      }
      this.tempFilePath = undefined;
    }
  }

  override async readAfterInit(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Promise<Buffer> {
    if (this.isInitializing || !this.tempFilePath) {
      return super.readAfterInit(address, size, offset);
    }
    try {
      await this.ensureOpen();
      const targetAddr = resolveAddress(address) + offset;

      // Rewind so we overwrite from the start, dump target memory into the
      // file, then flush so the local read below sees the fresh bytes.
      await this.backend.call(MsvcrtImpl.rewind, this.hFile);
      const written = await this.backend.call(
        MsvcrtImpl.fwrite,
        targetAddr,
        1,
        size,
        this.hFile,
      );
      if (Number(written) === size) {
        await this.backend.call(MsvcrtImpl.fflush, this.hFile);
        return fs.readFileSync(this.tempFilePath!).subarray(0, size);
      }
    } catch {
      // Fall through to backend read on any CRT staging or file lock failure
    }
    return super.readAfterInit(address, size, offset);
  }

  override readAfterInitSync(
    address: AddressLike,
    size: number,
    offset = 0,
  ): Buffer {
    if (this.isInitializingSync || !this.tempFilePath) {
      return super.readAfterInitSync(address, size, offset);
    }
    try {
      this.ensureOpenSync();
      const targetAddr = resolveAddress(address) + offset;

      this.backend.callSync(MsvcrtImpl.rewind, this.hFile);
      const written = this.backend.callSync(
        MsvcrtImpl.fwrite,
        targetAddr,
        1,
        size,
        this.hFile,
      );
      if (Number(written) === size) {
        this.backend.callSync(MsvcrtImpl.fflush, this.hFile);
        return fs.readFileSync(this.tempFilePath!).subarray(0, size);
      }
    } catch {
      // Fall through to backend read on any CRT staging or file lock failure
    }
    return super.readAfterInitSync(address, size, offset);
  }
}

/**
 * Middleware Accessor that redirects memory writes to transfer via a temporary file,
 * using standard C library calls (fopen, fread, fclose) in the target process.
 * This is useful to perform structured memory staging via file systems to handle large block updates safely.
 */
export class FileTransferWriteAccessor extends MsvcrtDependentMiddlewareAccessor {
  // The temp file is opened ONCE in onInit (fopen "rb") and the FILE* reused for
  // every transfer (see FileTransferReadAccessor). Each write drops the payload
  // into the file locally, rewinds the shared handle, and freads it into target.
  private hFile?: AddressLike;
  private tempFilePath?: string;

  protected override async onInit(): Promise<void> {
    await super.onInit();
    this.tempFilePath = path.join(
      os.tmpdir(),
      `exoproc-write-${randomUUID()}.tmp`,
    );
  }

  protected override onInitSync(): void {
    super.onInitSync();
    this.tempFilePath = path.join(
      os.tmpdir(),
      `exoproc-write-${randomUUID()}.tmp`,
    );
  }

  // Lazy open on first transfer -- see FileTransferReadAccessor.ensureOpen for
  // why this can't run in onInit. The temp file must already exist on disk (the
  // caller writes the payload before calling this) so fopen("rb") succeeds.
  //
  // Every internal call below goes through `this.backend` (the next stage
  // down the chain), never `this.root` -- `this.root` climbs back to the
  // *top* of the chain and back down through this very accessor, so a plain
  // plumbing write (the fopen path/mode strings) would re-enter
  // writeAfterInit()/writeAfterInitSync() while it's already running. Routing
  // through `this.backend` only ever moves further down the chain, so it
  // can't loop back into this class (or any class above it) at all -- no
  // reentrancy is possible, so no reentrancy flag is needed either.
  private async ensureOpen(): Promise<void> {
    if (this.hFile) return;
    const pathBuf = Buffer.from(this.tempFilePath! + '\0', 'utf8');
    const modeBuf = Buffer.from('rb\0', 'utf8');

    const pathPtr = await this.backend.alloc(pathBuf.length);
    const modePtr = await this.backend.alloc(modeBuf.length);
    await this.backend.write(pathPtr, pathBuf);
    await this.backend.write(modePtr, modeBuf);

    this.hFile = await this.backend.call(MsvcrtImpl.fopen, pathPtr, modePtr);
    await this.backend.free(pathPtr).catch(() => {});
    await this.backend.free(modePtr).catch(() => {});

    if (!this.hFile || Number(this.hFile) === 0) {
      this.hFile = undefined;
      throw new Error(
        `fopen failed to open temp file in read mode: ${this.tempFilePath}`,
      );
    }
  }

  private ensureOpenSync(): void {
    if (this.hFile) return;
    const pathBuf = Buffer.from(this.tempFilePath! + '\0', 'utf8');
    const modeBuf = Buffer.from('rb\0', 'utf8');

    const pathPtr = this.backend.allocSync(pathBuf.length);
    const modePtr = this.backend.allocSync(modeBuf.length);
    this.backend.writeSync(pathPtr, pathBuf);
    this.backend.writeSync(modePtr, modeBuf);

    this.hFile = this.backend.callSync(MsvcrtImpl.fopen, pathPtr, modePtr);
    try {
      this.backend.freeSync(pathPtr);
    } catch {
      /* ignore cleanup errors */
    }
    try {
      this.backend.freeSync(modePtr);
    } catch {
      /* ignore cleanup errors */
    }

    if (!this.hFile || Number(this.hFile) === 0) {
      this.hFile = undefined;
      throw new Error(
        `fopen failed to open temp file in read mode: ${this.tempFilePath}`,
      );
    }
  }

  protected override async onDeinit(): Promise<void> {
    // Close via `this.backend` -- see FileTransferReadAccessor.onDeinit.
    if (this.hFile) {
      await this.backend.call(MsvcrtImpl.fclose, this.hFile).catch(() => {});
      this.hFile = undefined;
    }
    if (this.tempFilePath) {
      try {
        fs.unlinkSync(this.tempFilePath);
      } catch {
        /* ignore cleanup errors */
      }
      this.tempFilePath = undefined;
    }
  }

  protected override onDeinitSync(): void {
    if (this.hFile) {
      try {
        this.backend.callSync(MsvcrtImpl.fclose, this.hFile);
      } catch {
        /* ignore cleanup errors */
      }
      this.hFile = undefined;
    }
    if (this.tempFilePath) {
      try {
        fs.unlinkSync(this.tempFilePath);
      } catch {
        /* ignore cleanup errors */
      }
      this.tempFilePath = undefined;
    }
  }

  override async writeAfterInit(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): Promise<number> {
    if (this.isInitializing || !this.tempFilePath) {
      return super.writeAfterInit(address, data, offset);
    }
    const targetAddr = resolveAddress(address) + offset;
    const buffer = data instanceof Buffer ? data : Buffer.from(data);

    try {
      // Put the payload in the file (local, truncating write) BEFORE opening so
      // fopen("rb") sees a valid file, then rewind the shared FILE* so fread
      // re-reads the freshly written bytes from offset 0.
      fs.writeFileSync(this.tempFilePath!, buffer);
      await this.ensureOpen();
      await this.backend.call(MsvcrtImpl.rewind, this.hFile);

      const readBytes = await this.backend.call(
        MsvcrtImpl.fread,
        targetAddr,
        1,
        buffer.length,
        this.hFile,
      );
      if (Number(readBytes) === buffer.length) {
        return buffer.length;
      }
    } catch {
      // Fall through to backend write on any CRT staging or file lock failure
    }
    return super.writeAfterInit(address, data, offset);
  }

  override writeAfterInitSync(
    address: AddressLike,
    data: Buffer | Uint8Array,
    offset = 0,
  ): number {
    if (this.isInitializingSync || !this.tempFilePath) {
      return super.writeAfterInitSync(address, data, offset);
    }
    const targetAddr = resolveAddress(address) + offset;
    const buffer = data instanceof Buffer ? data : Buffer.from(data);

    try {
      fs.writeFileSync(this.tempFilePath!, buffer);
      this.ensureOpenSync();
      this.backend.callSync(MsvcrtImpl.rewind, this.hFile);

      const readBytes = this.backend.callSync(
        MsvcrtImpl.fread,
        targetAddr,
        1,
        buffer.length,
        this.hFile,
      );
      if (Number(readBytes) === buffer.length) {
        return buffer.length;
      }
    } catch {
      // Fall through to backend write on any CRT staging or file lock failure
    }
    return super.writeAfterInitSync(address, data, offset);
  }
}
