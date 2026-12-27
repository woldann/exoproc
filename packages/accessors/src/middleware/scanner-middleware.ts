import {
  type AddressLike,
  memmem,
  memmem1,
  memmem2,
  memmem4,
  memmem8,
  memmemWithoutBuffer,
  MemoryProtection,
  MemoryState,
  MiddlewareAccessor,
  NativeMemory,
  Pattern,
  resolveAddress,
  Scanner,
} from 'bun-xffi';

export class ScannerMiddleware extends MiddlewareAccessor {
  /**
   * Shared by scan()/scanSync() -- pure decision of which memmemN machineCode
   * to upload and how to encode the needle for a given pattern width, no I/O.
   * `sc` still needs uploading (await machineCode() vs machineCodeSync()) by
   * the caller; `needleVal`/`isWithoutBuffer` are used directly once uploaded.
   */
  private static pickMemmemVariant(
    n: number,
    patBytes: Buffer,
  ): { sc: any; needleVal: bigint; isWithoutBuffer: boolean } {
    if (n === 1) {
      return {
        sc: memmem1,
        needleVal: BigInt(patBytes.readUInt8(0)),
        isWithoutBuffer: true,
      };
    } else if (n === 2) {
      return {
        sc: memmem2,
        needleVal: BigInt(patBytes.readUInt16LE(0)),
        isWithoutBuffer: true,
      };
    } else if (n === 3 || n === 5 || n === 6 || n === 7) {
      let val = 0n;
      for (let i = 0; i < n; i++) {
        val |= BigInt(patBytes[i]!) << BigInt(i * 8);
      }
      return { sc: memmemWithoutBuffer, needleVal: val, isWithoutBuffer: true };
    } else if (n === 4) {
      return {
        sc: memmem4,
        needleVal: BigInt(patBytes.readUInt32LE(0)),
        isWithoutBuffer: true,
      };
    } else if (n === 8) {
      return {
        sc: memmem8,
        needleVal: patBytes.readBigUInt64LE(0),
        isWithoutBuffer: true,
      };
    }
    return { sc: memmem, needleVal: 0n, isWithoutBuffer: false };
  }

  override async *scan(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): AsyncGenerator<NativeMemory> {
    const pat = typeof pattern === 'string' ? new Pattern(pattern) : pattern;
    const startAddr = BigInt(resolveAddress(address));
    const end = startAddr + BigInt(size);
    let current = startAddr;

    while (current < end) {
      const mbi = await this.root.query(current);
      const regionBase = BigInt(resolveAddress(mbi.BaseAddress));
      const regionSize = BigInt(mbi.RegionSize);
      const regionEnd = regionBase + regionSize;
      const isReadable =
        mbi.State === MemoryState.COMMIT &&
        !(mbi.Protect & MemoryProtection.GUARD) &&
        !!(mbi.Protect & pat.protect);

      if (isReadable) {
        const scanStart = current > regionBase ? current : regionBase;
        const scanEnd = end < regionEnd ? end : regionEnd;
        const scanSize = Number(scanEnd - scanStart);
        if (scanSize >= pat.length) {
          const n = pat.length;
          const { sc, needleVal, isWithoutBuffer } =
            ScannerMiddleware.pickMemmemVariant(n, pat.bytes);
          const addr = await this.root.machineCode(sc);
          const memmemFnRemote = sc.cloneForAddress(addr);
          let needleRemoteAddr: any = 0n;
          if (!isWithoutBuffer) {
            needleRemoteAddr = await this.root.alloc(n);
            await this.root.write(needleRemoteAddr, pat.bytes);
          }

          try {
            const memmemFn = async (haystack: bigint, haystackLen: bigint) => {
              const callArgs: any[] = [
                haystack,
                haystackLen,
                isWithoutBuffer ? needleVal : needleRemoteAddr,
              ];
              if (n !== 1 && n !== 2 && n !== 4 && n !== 8) {
                callArgs.push(BigInt(n));
              }
              const res = await this.root.call(memmemFnRemote, ...callArgs);
              return BigInt(resolveAddress(res));
            };

            yield* Scanner.scan(
              new NativeMemory(scanStart, scanSize),
              pat,
              memmemFn,
            );
          } finally {
            if (BigInt(resolveAddress(needleRemoteAddr)) !== 0n) {
              await this.root.free(needleRemoteAddr, n);
            }
          }
        }
      }
      if (regionEnd <= current) break;
      current = regionEnd;
    }
  }

  override *scanSync(
    address: AddressLike,
    size: number,
    pattern: Pattern | string,
  ): Generator<NativeMemory> {
    const pat = typeof pattern === 'string' ? new Pattern(pattern) : pattern;
    const startAddr = BigInt(resolveAddress(address));
    const end = startAddr + BigInt(size);
    let current = startAddr;

    while (current < end) {
      const mbi = this.root.querySync(current);
      const regionBase = BigInt(resolveAddress(mbi.BaseAddress));
      const regionSize = BigInt(mbi.RegionSize);
      const regionEnd = regionBase + regionSize;
      const isReadable =
        mbi.State === MemoryState.COMMIT &&
        !(mbi.Protect & MemoryProtection.GUARD) &&
        !!(mbi.Protect & pat.protect);

      if (isReadable) {
        const scanStart = current > regionBase ? current : regionBase;
        const scanEnd = end < regionEnd ? end : regionEnd;
        const scanSize = Number(scanEnd - scanStart);
        if (scanSize >= pat.length) {
          const n = pat.length;
          const { sc, needleVal, isWithoutBuffer } =
            ScannerMiddleware.pickMemmemVariant(n, pat.bytes);
          const addr = this.root.machineCodeSync(sc);
          const memmemFnRemote = sc.cloneForAddress(addr);
          let needleRemoteAddr: any = 0n;
          if (!isWithoutBuffer) {
            needleRemoteAddr = this.root.allocSync(n);
            this.root.writeSync(needleRemoteAddr, pat.bytes);
          }

          try {
            const memmemFn = (haystack: bigint, haystackLen: bigint) => {
              const callArgs: any[] = [
                haystack,
                haystackLen,
                isWithoutBuffer ? needleVal : needleRemoteAddr,
              ];
              if (n !== 1 && n !== 2 && n !== 4 && n !== 8) {
                callArgs.push(BigInt(n));
              }
              const res = this.root.callSync(memmemFnRemote, ...callArgs);
              return BigInt(resolveAddress(res));
            };

            yield* Scanner.scanSync(
              new NativeMemory(scanStart, scanSize),
              pat,
              memmemFn,
            );
          } finally {
            if (BigInt(resolveAddress(needleRemoteAddr)) !== 0n) {
              this.root.freeSync(needleRemoteAddr, n);
            }
          }
        }
      }
      if (regionEnd <= current) break;
      current = regionEnd;
    }
  }
}
