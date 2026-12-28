import { type CFunction } from './cfunction.js';
import { type AddressLike } from './pointer.js';
import { resolveAddress } from './ffi.js';
import { CType, normalizeType, type CCallResult } from './types.js';
import { type ICallableMemoryAccessor } from './iaccessor.js';
import {
  AbstractMemoryAccessor,
  concreteLocalMemoryAccessor,
  LocalMemoryAccessor,
  RemoteMemoryAccessor,
} from './accessor/index.js';
import { Kernel32Impl } from './win/kernel32.js';
import { waitAsync, type WaitOutcome } from './waiter.js';

/**
 * Thrown by `RemoteCallableMemoryAccessor.call()` when the remote thread
 * doesn't signal `'signaled'` before reading `GetExitCodeThread`.
 */
export class RemoteCallTimeoutError extends Error {
  constructor(public readonly outcome: 'timeout' | 'error') {
    super(
      `Remote thread call did not complete (waitAsync outcome: ${outcome})`,
    );
    this.name = 'RemoteCallTimeoutError';
  }
}

export abstract class AbstractCallableMemoryAccessor
  extends AbstractMemoryAccessor
  implements ICallableMemoryAccessor
{
  abstract call(func: CFunction, ...args: any[]): Promise<CCallResult>;
}

/**
 * `LocalMemoryAccessor` now implements `ICallableMemoryAccessor` directly.
 * Kept as clean aliases for existing imports.
 */
export const LocalCallableMemoryAccessor = LocalMemoryAccessor;
export const localCallableMemoryAccessor = concreteLocalMemoryAccessor;

/**
 * `RemoteMemoryAccessor` extended with `call()` via `CreateRemoteThread` + `waitAsync`.
 */
export class RemoteCallableMemoryAccessor
  extends RemoteMemoryAccessor
  implements ICallableMemoryAccessor
{
  protected readonly kernel32 = Kernel32Impl;
  protected readonly waitTimeout: number;

  constructor(
    processId: number,
    options: {
      handle?: AddressLike;
      access?: number;
      inheritHandle?: boolean;
      closeHandle?: boolean;
      waitTimeout?: number;
    } = {},
  ) {
    super(processId, options);
    this.waitTimeout = options.waitTimeout ?? 5000;
  }

  async call(func: CFunction, ...args: any[]): Promise<CCallResult> {
    if (
      typeof (func as any).shouldCloneForAccessor === 'function' &&
      (func as any).shouldCloneForAccessor(this)
    ) {
      const addr = await this.machineCode(func as any);
      func = (func as any).cloneForAddress(addr);
    }
    const returns = func.returns;
    const normRet = normalizeType(returns);
    if (
      [
        'i8',
        'u8',
        'i16',
        'u16',
        'i32',
        'u32',
        'bool',
        'ptr',
        'cstring',
        'cwstring',
      ].indexOf(normRet) === -1 &&
      returns !== 'void'
    ) {
      throw new Error(
        `RemoteCallableMemoryAccessor.call: Unsupported return type '${returns}'. Only 32-bit scalars, pointers, or void are supported.`,
      );
    }

    const startAddress = func.ptr;
    const parameter = args.length === 0 ? null : resolveAddress(args[0]);
    const threadIdBuffer = Buffer.alloc(4);
    const thread = this.kernel32.CreateRemoteThread(
      this.handle,
      null,
      1048576,
      startAddress,
      parameter,
      0,
      threadIdBuffer,
    );
    if (!thread) {
      throw new Error(`CreateRemoteThread failed for ${String(startAddress)}`);
    }

    try {
      const outcome: WaitOutcome = await waitAsync(
        BigInt(resolveAddress(thread)),
        this.waitTimeout,
      );
      if (outcome !== 'signaled') {
        throw new RemoteCallTimeoutError(outcome);
      }
      const exitCode = Buffer.alloc(4);
      if (!this.kernel32.GetExitCodeThread(thread, exitCode)) {
        throw new Error('GetExitCodeThread failed');
      }

      const code = exitCode.readUInt32LE(0);
      if (returns === CType.void || returns === 'void') {
        return undefined;
      }
      if (normRet === 'bool') {
        return code !== 0;
      }
      if (
        normRet === 'ptr' ||
        normRet === 'cstring' ||
        normRet === 'cwstring'
      ) {
        return BigInt(code);
      }
      return code;
    } finally {
      this.kernel32.CloseHandle(thread);
    }
  }
}

// Backwards-compatible alias
export const RemoteProcessMemoryAccessor = RemoteCallableMemoryAccessor;
