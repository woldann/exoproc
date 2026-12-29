import { byte, dword, qword } from 'exoproc-asm';
import { normalizeType, type CTypeOrString } from 'bun-xffi';
import { gprForSlot, maskFromArgTypes, xmmForSlot } from './abi.js';
import { buildCallThunkBytes } from './call-bytes.js';
import { defineThunk } from './define.js';
import { ioExactThunk, PIPE_FRAME_HEADER_SIZE } from './pipe-bridge.js';
import { retThunk } from './primitives.js';
import type { ThunkDef } from './types.js';

/** Matches `exoproc-utils` `FrameType` constants for hook callbacks. */
export const HOOK_FRAME_TYPE = {
  CALLBACK_REQ: 0x20,
  CALLBACK_RES: 0x21,
} as const;

/** Target -> JS payload subtype (byte 0 of CALLBACK_REQ payload). */
export const HOOK_SUBTYPE = {
  HIT: 0x01,
  ORIG_RESULT: 0x02,
  CALL_RESULT: 0x03,
} as const;

/** JS -> Target action (byte 0 of CALLBACK_RES payload). */
export const HOOK_ACTION = {
  RESUME: 0x00,
  CALL_ORIGINAL: 0x01,
  CALL: 0x02,
} as const;

/**
 * Fixed byte length of the `HIT` payload:
 * `[subType: u32, hookId: u32, tid: u32, argCount: u32, argsPtr: u64]`.
 * Arguments stay in the calling thread's dynamically-sized stack buffer at
 * `argsPtr` and are read lazily by the host accessor instead of being pushed
 * over the NamedPipe.
 */
export const HOOK_HIT_SIZE = 24;
/** Fixed byte length of the `ORIG_RESULT` / `CALL_RESULT` payload. */
export const HOOK_ORIG_RESULT_SIZE = 24;
/** Fixed byte length of the `RESUME` payload. */
export const HOOK_RESUME_SIZE = 16;
/** Fixed byte length of the `CALL_ORIGINAL` header before `args[]`. */
export const HOOK_CALL_ORIG_HEADER_SIZE = 8;
/** Fixed byte length of the generic `CALL` header (`[action, pad3, argCount, fnAddr]`). */
export const HOOK_CALL_HEADER_SIZE = 16;

/**
 * Target-side concurrency strategy for hook dispatchers:
 * - `'lock'`: serializes concurrent target threads through a Win32
 *   `CRITICAL_SECTION` (reentrant on the same thread, safe for multi-threaded targets).
 * - `'single-thread'`: lock-free fast path assuming hook hits arrive from one
 *   thread at a time (zero lock overhead).
 */
export type HookConcurrencyMode = 'lock' | 'single-thread';

function align16(value: number): number {
  return (value + 15) & ~15;
}

function isFloatType(type: CTypeOrString): boolean {
  const n = normalizeType(type);
  return n === 'f32' || n === 'f64';
}

/**
 * Pluggable lock helper thunk calling `kernel32!EnterCriticalSection(csAddr)`
 * via a zero-overhead tail jump (shared across all hook dispatchers for a PID).
 */
export function createCriticalSectionLockThunk(
  criticalSectionAddr: bigint,
): ThunkDef {
  const addr = BigInt.asUintN(64, criticalSectionAddr);
  return defineThunk(`hook:cs_lock:0x${addr.toString(16)}`, (t) => {
    const csSlot = t.qword(addr);
    const pEnter = t.import('kernel32!EnterCriticalSection');
    t.load('rcx', csSlot);
    t.jumpImport(pEnter);
  });
}

/**
 * Pluggable unlock helper thunk calling `kernel32!LeaveCriticalSection(csAddr)`
 * via a zero-overhead tail jump (shared across all hook dispatchers for a PID).
 */
export function createCriticalSectionUnlockThunk(
  criticalSectionAddr: bigint,
): ThunkDef {
  const addr = BigInt.asUintN(64, criticalSectionAddr);
  return defineThunk(`hook:cs_unlock:0x${addr.toString(16)}`, (t) => {
    const csSlot = t.qword(addr);
    const pLeave = t.import('kernel32!LeaveCriticalSection');
    t.load('rcx', csSlot);
    t.jumpImport(pLeave);
  });
}

export interface HookPipeThunkOptions {
  /** Windows named pipe path (e.g. `\\\\.\\pipe\\exoproc_hooks_123`). */
  readonly pipeName: string;
  /** Target-process 8-byte RW slot caching the single shared NamedPipe `HANDLE`. */
  readonly handleSlotAddr: bigint;
}

/**
 * Shared per-PID/pipe helper thunk returning the single shared NamedPipe
 * `HANDLE` cached in `handleSlotAddr` (lazily opened once via `CreateFileA`
 * on the first hit; zero `TlsAlloc` / `TlsGetValue` overhead).
 *
 * Signature: `HANDLE get_shared_pipe_handle(void)` (returns `0` on failure).
 */
export function createHookPipeThunk(options: HookPipeThunkOptions): ThunkDef {
  const slotAddr = BigInt.asUintN(64, options.handleSlotAddr);
  return defineThunk(
    `hook:shared_pipe:${options.pipeName}:0x${slotAddr.toString(16)}`,
    (t) => {
      const pipeName = t.asciiZ(options.pipeName);
      const handleSlotPtr = t.qword(slotAddr);
      const pCreateFileA = t.import('kernel32!CreateFileA');

      const cachedLbl = t.createLabel();
      const failLbl = t.createLabel();

      // 1 push (0x08) + ret (0x08) + shadow (0x40) = 0x50 -> rsp%16==0 before calls
      t.frame({ save: ['rbx'], shadow: 0x40 }, () => {
        t.load('rbx', handleSlotPtr);
        t.asm((a) => {
          a.mov('rax', qword('rbx', 0));
          a.test('rax', 'rax');
        });
        t.jne(cachedLbl);

        // CreateFileA(pipeName, GENERIC_READ|WRITE, 0, NULL, OPEN_EXISTING, 0, NULL)
        t.lea('rcx', pipeName);
        t.asm((a) => {
          a.mov('edx', 0xc0000000);
          a.xor('r8d', 'r8d');
          a.xor('r9d', 'r9d');
          a.mov(qword('rsp', 0x20), 3);
          a.mov(qword('rsp', 0x28), 0);
          a.mov(qword('rsp', 0x30), 0);
        });
        t.callImport(pCreateFileA);
        t.asm((a) => a.cmp('rax', -1n));
        t.je(failLbl);
        t.asm((a) => a.mov(qword('rbx', 0), 'rax'));
        t.jmp(cachedLbl);

        t.bind(failLbl);
        t.asm((a) => a.xor('eax', 'eax'));

        t.bind(cachedLbl);
      });
      t.exit(retThunk());
    },
  );
}

export interface HookBridgeBaseOptions {
  /** Windows named pipe path shared by all hooks for this manager. */
  readonly pipeName: string;
  /** Target-process 8-byte RW slot caching the single shared NamedPipe `HANDLE`. */
  readonly handleSlotAddr: bigint;
  /** Target-side concurrency strategy (default: `'lock'`). */
  readonly concurrency?: HookConcurrencyMode;
  /** Target-process `RTL_CRITICAL_SECTION` address (required when `concurrency === 'lock'`). */
  readonly criticalSectionAddr?: bigint;
}

export interface HookDispatchThunkOptions extends HookBridgeBaseOptions {
  /** GPR/XMM bitmask for slots 0..3 (`maskFromArgTypes`). */
  readonly mask: number;
  /** Maximum argument count supported by RPC `CALL`/`CALL_ORIGINAL` payloads. */
  readonly maxArgs: number;
  /** Representative argument types matching `mask` (used for `call:dynamic`). */
  readonly argTypes: readonly CTypeOrString[];
  /** Whether to mirror `xmm0` <-> `rax` for float/double returns. */
  readonly floatReturn?: boolean;
}

function resolveConcurrencyThunks(options: HookBridgeBaseOptions): {
  lockThunk?: ThunkDef;
  unlockThunk?: ThunkDef;
  lockKeyPart: string;
} {
  const concurrency: HookConcurrencyMode = options.concurrency ?? 'lock';
  if (concurrency === 'single-thread') {
    return { lockKeyPart: 'single' };
  }
  if (options.criticalSectionAddr === undefined) {
    throw new Error("concurrency 'lock' requires criticalSectionAddr");
  }
  const csAddr = BigInt.asUintN(64, options.criticalSectionAddr);
  return {
    lockThunk: createCriticalSectionLockThunk(csAddr),
    unlockThunk: createCriticalSectionUnlockThunk(csAddr),
    lockKeyPart: `lock:0x${csAddr.toString(16)}`,
  };
}

/**
 * Shared NamedPipe hook dispatcher called by tiny per-hook entry stubs:
 * `uint64 hook_dispatch(uint32 hookId=ecx, void* trampoline=rdx, uint32 argCount=r8d, uint64* origArgs=r9)`
 *
 * Sends a fixed 24-byte `HIT` frame containing `argsPtr = origArgs` (arguments
 * remain on the calling thread's dynamically-sized stack buffer and are read
 * lazily by the host accessor). Installed **once** per
 * `(pipeName, handleSlotAddr, concurrency, mask, maxArgs, floatReturn)`.
 */
export function createHookDispatchThunk(
  options: HookDispatchThunkOptions,
): ThunkDef {
  const slotAddr = BigInt.asUintN(64, options.handleSlotAddr);
  const maxArgs = Math.max(16, options.maxArgs);
  const floatReturn = Boolean(options.floatReturn);
  const payloadCap = align16(
    Math.max(
      HOOK_HIT_SIZE,
      HOOK_ORIG_RESULT_SIZE,
      HOOK_CALL_HEADER_SIZE + maxArgs * 8,
    ),
  );

  const { lockThunk, unlockThunk, lockKeyPart } =
    resolveConcurrencyThunks(options);

  // Stack layout after 7 pushes (0x38B) + sub rsp, frameSize (rsp%16==0)
  const offBytesIo = 0x28;
  const offHookId = 0x30;
  const offOrigArgsPtr = 0x38;
  const offHdr = 0x40;
  const offPayload = 0x50;
  const frameSize = align16(offPayload + payloadCap);

  const pipeThunk = createHookPipeThunk({
    pipeName: options.pipeName,
    handleSlotAddr: slotAddr,
  });
  const ioExact = ioExactThunk();
  const callDynamic: ThunkDef = {
    key: `call:dynamic:m${options.mask}:call`,
    kind: 'callable',
    bytes: buildCallThunkBytes({
      signature: { returns: 'u64', args: [...options.argTypes] },
    }),
  };
  // Shared all-GPR dynamic caller for arbitrary Win32 RPC calls (`HOOK_ACTION.CALL`).
  // When `options.mask === 0`, ThunkRegistry deduplicates this to the exact same slot.
  const callDynamicGpr: ThunkDef =
    options.mask === 0
      ? callDynamic
      : {
          key: 'call:dynamic:m0:call',
          kind: 'callable',
          bytes: buildCallThunkBytes({
            signature: { returns: 'u64', args: [] },
          }),
        };

  return defineThunk(
    `hook:js_dispatch:${options.pipeName}:0x${slotAddr.toString(16)}:${lockKeyPart}:m${options.mask}:a${maxArgs}:${floatReturn ? 'f' : 'i'}`,
    (t) => {
      const handleSlotPtr = t.qword(slotAddr);
      const pReadFile = t.import('kernel32!ReadFile');
      const pWriteFile = t.import('kernel32!WriteFile');
      const pCloseHandle = t.import('kernel32!CloseHandle');
      const pGetTid = t.import('kernel32!GetCurrentThreadId');

      const fallbackNoHandleLbl = t.createLabel();
      const pipeFailLbl = t.createLabel();
      const onCallOrigLbl = t.createLabel();
      const onCallLbl = t.createLabel();
      const sendResultLbl = t.createLabel();
      const doneLbl = t.createLabel();
      const epilogueLbl = t.createLabel();

      t.asm((a) => {
        a.push('rbx');
        a.push('rsi');
        a.push('rdi');
        a.push('r12');
        a.push('r13');
        a.push('r14');
        a.push('r15');
        a.sub('rsp', frameSize);

        // Save incoming dispatch params: (hookId=ecx, trampoline=rdx, argCount=r8d, origArgs=r9)
        a.mov(dword('rsp', offHookId), 'ecx');
        a.mov('rdi', 'rdx');
        a.mov('esi', 'r8d');
        a.mov(qword('rsp', offOrigArgsPtr), 'r9');

        a.lea('r12', qword('rsp', offHdr));
        a.lea('r13', qword('rsp', offPayload));
        a.lea('r14', qword('rsp', offBytesIo));
      });

      // Pluggable target-side lock (omitted completely in 'single-thread' mode)
      if (lockThunk) {
        t.call(lockThunk);
      }

      // Resolve single shared NamedPipe handle
      t.call(pipeThunk);
      t.asm((a) => a.test('rax', 'rax'));
      t.je(fallbackNoHandleLbl);
      t.asm((a) => a.mov('rbx', 'rax'));

      // Fetch current thread ID into r15d and build fixed 24-byte HIT payload
      t.callImport(pGetTid);
      t.asm((a) => {
        a.mov('r15d', 'eax');

        // frame9 header: [len=HOOK_HIT_SIZE(24), type=CALLBACK_REQ, reqId=hookId]
        a.mov('eax', dword('rsp', offHookId));
        a.mov(dword('r12', 0), HOOK_HIT_SIZE);
        a.mov(dword('r12', 5), 'eax');

        // HIT payload: [subType=1, hookId, tid, argCount, argsPtr]
        a.mov(dword('r13', 0), HOOK_SUBTYPE.HIT);
        a.mov(dword('r13', 4), 'eax');
        a.mov(dword('r13', 8), 'r15d');
        a.mov(dword('r13', 12), 'esi');
        a.mov('r10', qword('rsp', offOrigArgsPtr));
        a.mov(qword('r13', 16), 'r10');

        a.mov('eax', HOOK_FRAME_TYPE.CALLBACK_REQ);
        a.movByteToMemory(byte('r12', 4), 'rax');

        // Send HIT header
        a.mov('rcx', 'rbx');
        a.mov('rdx', 'r12');
        a.mov('r8d', PIPE_FRAME_HEADER_SIZE);
        a.mov(qword('rsp', 0x20), 'r14');
      });
      t.load('r9', pWriteFile);
      t.call(ioExact);
      t.jeZeroEax(pipeFailLbl);

      // Send fixed 24-byte HIT payload
      t.asm((a) => {
        a.mov('rcx', 'rbx');
        a.mov('rdx', 'r13');
        a.mov('r8d', HOOK_HIT_SIZE);
        a.mov(qword('rsp', 0x20), 'r14');
      });
      t.load('r9', pWriteFile);
      t.call(ioExact);
      t.jeZeroEax(pipeFailLbl);

      // Command loop: 0..N CALL_ORIGINAL / CALL followed by RESUME
      t.loop((ctrl) => {
        t.asm((a) => {
          a.mov('rcx', 'rbx');
          a.mov('rdx', 'r12');
          a.mov('r8d', PIPE_FRAME_HEADER_SIZE);
          a.mov(qword('rsp', 0x20), 'r14');
        });
        t.load('r9', pReadFile);
        t.call(ioExact);
        t.jeZeroEax(pipeFailLbl);

        t.asm((a) => {
          a.mov('r8d', dword('r12', 0));
          a.test('r8d', 'r8d');
        });
        t.je(pipeFailLbl);
        t.asm((a) => a.cmp('r8d', payloadCap));
        t.ja(pipeFailLbl);

        t.asm((a) => {
          a.mov('rcx', 'rbx');
          a.mov('rdx', 'r13');
          a.mov(qword('rsp', 0x20), 'r14');
        });
        t.load('r9', pReadFile);
        t.call(ioExact);
        t.jeZeroEax(pipeFailLbl);

        t.asm((a) => {
          a.movzx('eax', byte('r13', 0));
          a.cmp('eax', HOOK_ACTION.CALL_ORIGINAL);
        });
        t.je(onCallOrigLbl);
        t.asm((a) => a.cmp('eax', HOOK_ACTION.CALL));
        t.je(onCallLbl);

        // RESUME
        t.asm((a) => a.mov('rax', qword('r13', 8)));
        t.jmp(doneLbl);

        // CALL_ORIGINAL on this exact thread
        t.bind(onCallOrigLbl);
        t.asm((a) => {
          a.mov('rcx', 'rdi');
          a.mov('edx', dword('r13', 4));
          a.lea('r8', qword('r13', HOOK_CALL_ORIG_HEADER_SIZE));
        });
        t.call(callDynamic);
        if (floatReturn) {
          t.asm((a) => a.movq('rax', 'xmm0'));
        }
        t.asm((a) => {
          a.mov(qword('r13', 16), 'rax');
          a.mov(dword('r13', 0), HOOK_SUBTYPE.ORIG_RESULT);
        });
        t.jmp(sendResultLbl);

        // Generic CALL(fnAddress, argCount, args[]) on this exact thread
        t.bind(onCallLbl);
        t.asm((a) => {
          a.mov('rcx', qword('r13', 8));
          a.mov('edx', dword('r13', 4));
          a.lea('r8', qword('r13', HOOK_CALL_HEADER_SIZE));
        });
        t.call(callDynamicGpr);
        t.asm((a) => {
          a.mov(qword('r13', 16), 'rax');
          a.mov(dword('r13', 0), HOOK_SUBTYPE.CALL_RESULT);
        });

        t.bind(sendResultLbl);
        t.asm((a) => {
          a.mov('eax', dword('rsp', offHookId));
          a.mov(dword('r13', 4), 'eax');
          a.mov(dword('r13', 8), 'r15d');
          a.mov(dword('r13', 12), 0);

          a.mov(dword('r12', 0), HOOK_ORIG_RESULT_SIZE);
          a.mov(dword('r12', 5), 'eax');
          a.mov('eax', HOOK_FRAME_TYPE.CALLBACK_REQ);
          a.movByteToMemory(byte('r12', 4), 'rax');

          a.mov('rcx', 'rbx');
          a.mov('rdx', 'r12');
          a.mov('r8d', PIPE_FRAME_HEADER_SIZE);
          a.mov(qword('rsp', 0x20), 'r14');
        });
        t.load('r9', pWriteFile);
        t.call(ioExact);
        t.jeZeroEax(pipeFailLbl);

        t.asm((a) => {
          a.mov('rcx', 'rbx');
          a.mov('rdx', 'r13');
          a.mov('r8d', HOOK_ORIG_RESULT_SIZE);
          a.mov(qword('rsp', 0x20), 'r14');
        });
        t.load('r9', pWriteFile);
        t.call(ioExact);
        t.jeZeroEax(pipeFailLbl);
        ctrl.continue();
      });

      // Pipe failed: clear shared handle slot, close handle, release lock, fail open
      t.bind(pipeFailLbl);
      t.load('rax', handleSlotPtr);
      t.asm((a) => {
        a.xor('ecx', 'ecx');
        a.mov(qword('rax', 0), 'rcx');
        a.mov('rcx', 'rbx');
      });
      t.callImport(pCloseHandle);

      t.bind(fallbackNoHandleLbl);
      if (unlockThunk) {
        // Release target-side lock BEFORE invoking the original trampoline
        t.call(unlockThunk);
      }
      t.asm((a) => {
        a.mov('rcx', 'rdi');
        a.mov('edx', 'esi');
        a.mov('r8', qword('rsp', offOrigArgsPtr));
      });
      t.call(callDynamic);
      // Both integer (rax) and float (xmm0) return registers are already populated.
      t.jmp(epilogueLbl);

      t.bind(doneLbl);
      if (unlockThunk) {
        // Preserve JS return value in callee-saved r15 across LeaveCriticalSection
        t.asm((a) => a.mov('r15', 'rax'));
        t.call(unlockThunk);
        t.asm((a) => a.mov('rax', 'r15'));
      }
      if (floatReturn) {
        t.asm((a) => a.movq('xmm0', 'rax'));
      }

      t.bind(epilogueLbl);
      t.asm((a) => {
        a.add('rsp', frameSize);
        a.pop('r15');
        a.pop('r14');
        a.pop('r13');
        a.pop('r12');
        a.pop('rdi');
        a.pop('rsi');
        a.pop('rbx');
      });
      t.exit(retThunk());
    },
  );
}

export interface HookBridgeThunkOptions extends HookBridgeBaseOptions {
  /** Logical hook ID sent in every `HIT` / `ORIG_RESULT` frame. */
  readonly hookId: number;
  /** Relocated original function address (`hook.trampoline`). */
  readonly trampoline: bigint;
  /** Incoming Win64 argument types from the hooked `CFunction` signature. */
  readonly argTypes: readonly CTypeOrString[];
  /** Return type of the hooked `CFunction` (defaults to `'ptr'`). */
  readonly returns?: CTypeOrString;
}

/**
 * Builds a tiny per-hook entry stub (~50–90B) that allocates exact stack space
 * for `argTypes.length` arguments (no fixed arg buffer), captures incoming
 * register/stack arguments into that stack buffer, and delegates dispatch to
 * the shared `hook:js_dispatch` thunk.
 */
export function createHookBridgeThunk(
  options: HookBridgeThunkOptions,
): ThunkDef {
  const argTypes = [...options.argTypes];
  const argCount = argTypes.length;
  const mask = maskFromArgTypes(argTypes);
  const floatReturn = isFloatType(options.returns ?? 'ptr');
  const maxArgs = Math.max(16, argCount);
  const hookId = options.hookId >>> 0;

  const { lockKeyPart } = resolveConcurrencyThunks(options);

  const offArgs = 0x20;
  // Exact stack reservation for this hook's argCount (0B for 0 args, align16(N*8) otherwise).
  // rsp%16==8 at entry -> sub by 0x28 + 16*k keeps rsp%16==0 before calling dispatch.
  const argsBytes = argCount === 0 ? 0 : align16(argCount * 8);
  const frameSize = 0x28 + argsBytes;

  const dispatchThunk = createHookDispatchThunk({
    pipeName: options.pipeName,
    handleSlotAddr: options.handleSlotAddr,
    concurrency: options.concurrency,
    criticalSectionAddr: options.criticalSectionAddr,
    mask,
    maxArgs,
    argTypes,
    floatReturn,
  });

  return defineThunk(
    `hook:js_bridge:${hookId}:${options.pipeName}:${lockKeyPart}:m${mask}:a${argCount}`,
    (t) => {
      t.asm((a) => {
        a.sub('rsp', frameSize);

        const regSlots = Math.min(4, argCount);
        for (let i = 0; i < regSlots; i++) {
          const dst = qword('rsp', offArgs + i * 8);
          if (mask & (1 << i)) {
            a.movq(dst, xmmForSlot(i));
          } else {
            a.mov(dst, gprForSlot(i));
          }
        }
        for (let i = 4; i < argCount; i++) {
          const src = qword('rsp', frameSize + 0x28 + (i - 4) * 8);
          const dst = qword('rsp', offArgs + i * 8);
          a.mov('r10', src);
          a.mov(dst, 'r10');
        }

        a.mov('ecx', hookId);
        a.mov('rdx', BigInt.asUintN(64, options.trampoline));
        a.mov('r8d', argCount);
        a.lea('r9', qword('rsp', offArgs));
      });
      t.call(dispatchThunk);
      t.asm((a) => a.add('rsp', frameSize));
      t.exit(retThunk());
    },
  );
}
