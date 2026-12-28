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

/** Fixed byte length of the `HIT` header before `args[]`. */
export const HOOK_HIT_HEADER_SIZE = 16;
/** Fixed byte length of the `ORIG_RESULT` / `CALL_RESULT` payload. */
export const HOOK_ORIG_RESULT_SIZE = 24;
/** Fixed byte length of the `RESUME` payload. */
export const HOOK_RESUME_SIZE = 16;
/** Fixed byte length of the `CALL_ORIGINAL` header before `args[]`. */
export const HOOK_CALL_ORIG_HEADER_SIZE = 8;
/** Fixed byte length of the generic `CALL` header (`[action, pad3, argCount, fnAddr]`). */
export const HOOK_CALL_HEADER_SIZE = 16;

function align16(value: number): number {
  return (value + 15) & ~15;
}

function isFloatType(type: CTypeOrString): boolean {
  const n = normalizeType(type);
  return n === 'f32' || n === 'f64';
}

export interface HookPipeThunkOptions {
  /** Windows named pipe path (e.g. `\\\\.\\pipe\\exoproc_hooks_123`). */
  readonly pipeName: string;
  /** Target-process TLS slot allocated once via `TlsAlloc()`. */
  readonly tlsSlot: number;
}

/**
 * Shared per-PID/pipe helper thunk returning the calling thread's dedicated
 * NamedPipe `HANDLE` (cached in `tlsSlot` so hits are lock-free and avoid
 * repeated `CreateFileA` syscalls).
 *
 * Signature: `HANDLE get_pipe_handle(void)` (returns `0` on failure).
 */
export function createHookPipeThunk(options: HookPipeThunkOptions): ThunkDef {
  return defineThunk(
    `hook:tls_pipe:${options.pipeName}:${options.tlsSlot}`,
    (t) => {
      const pipeName = t.asciiZ(options.pipeName);
      const pTlsGetValue = t.import('kernel32!TlsGetValue');
      const pTlsSetValue = t.import('kernel32!TlsSetValue');
      const pCreateFileA = t.import('kernel32!CreateFileA');

      const cachedLbl = t.createLabel();
      const failLbl = t.createLabel();

      // 1 push (0x08) + ret (0x08) + shadow (0x40) = 0x50 -> rsp%16==0 before calls
      t.frame({ save: ['rbx'], shadow: 0x40 }, () => {
        t.asm((a) => a.mov('ecx', options.tlsSlot));
        t.callImport(pTlsGetValue);
        t.asm((a) => a.test('rax', 'rax'));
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
        t.asm((a) => {
          a.mov('rbx', 'rax');
          a.mov('ecx', options.tlsSlot);
          a.mov('rdx', 'rbx');
        });
        t.callImport(pTlsSetValue);
        t.asm((a) => a.mov('rax', 'rbx'));
        t.jmp(cachedLbl);

        t.bind(failLbl);
        t.asm((a) => a.xor('eax', 'eax'));

        t.bind(cachedLbl);
      });
      t.exit(retThunk());
    },
  );
}

export interface HookDispatchThunkOptions {
  /** Windows named pipe path shared by all hooks for this manager. */
  readonly pipeName: string;
  /** Target-process TLS slot allocated once via `TlsAlloc()`. */
  readonly tlsSlot: number;
  /** GPR/XMM bitmask for slots 0..3 (`maskFromArgTypes`). */
  readonly mask: number;
  /** Maximum argument count supported by this shared dispatcher (bucketed >= 8). */
  readonly maxArgs: number;
  /** Representative argument types matching `mask` (used for `call:dynamic`). */
  readonly argTypes: readonly CTypeOrString[];
  /** Whether to mirror `xmm0` <-> `rax` for float/double returns. */
  readonly floatReturn?: boolean;
}

/**
 * Shared NamedPipe hook dispatcher called by tiny per-hook entry stubs:
 * `uint64 hook_dispatch(uint32 hookId=ecx, void* trampoline=rdx, uint32 argCount=r8d, uint64* origArgs=r9)`
 *
 * Installed **once** per `(pipeName, tlsSlot, mask, maxArgs, floatReturn)` so
 * every additional hook only allocates a ~60–90B entry stub.
 */
export function createHookDispatchThunk(
  options: HookDispatchThunkOptions,
): ThunkDef {
  const maxArgs = Math.max(8, options.maxArgs);
  const floatReturn = Boolean(options.floatReturn);
  const payloadCap = align16(Math.max(32, HOOK_HIT_HEADER_SIZE + maxArgs * 8));

  // Stack layout after 7 pushes (0x38B) + sub rsp, frameSize (rsp%16==0)
  const offBytesIo = 0x28;
  const offHookId = 0x30;
  const offOrigArgsPtr = 0x38;
  const offHdr = 0x40;
  const offPayload = 0x50;
  const frameSize = align16(offPayload + payloadCap);

  const pipeThunk = createHookPipeThunk({
    pipeName: options.pipeName,
    tlsSlot: options.tlsSlot,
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
    `hook:js_dispatch:${options.pipeName}:${options.tlsSlot}:m${options.mask}:a${maxArgs}:${floatReturn ? 'f' : 'i'}`,
    (t) => {
      const pReadFile = t.import('kernel32!ReadFile');
      const pWriteFile = t.import('kernel32!WriteFile');
      const pCloseHandle = t.import('kernel32!CloseHandle');
      const pTlsSetValue = t.import('kernel32!TlsSetValue');
      const pGetTid = t.import('kernel32!GetCurrentThreadId');

      const copyDoneLbl = t.createLabel();
      const fallbackNoHandleLbl = t.createLabel();
      const pipeFailLbl = t.createLabel();
      const onCallOrigLbl = t.createLabel();
      const onCallLbl = t.createLabel();
      const sendResultLbl = t.createLabel();
      const doneLbl = t.createLabel();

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

      // Resolve per-thread TLS pipe handle
      t.call(pipeThunk);
      t.asm((a) => a.test('rax', 'rax'));
      t.je(fallbackNoHandleLbl);
      t.asm((a) => a.mov('rbx', 'rax'));

      // Fetch current thread ID into r15d
      t.callImport(pGetTid);
      t.asm((a) => {
        a.mov('r15d', 'eax');

        // Copy origArgs[0..argCount-1] -> [r13 + HOOK_HIT_HEADER_SIZE]
        a.xor('ecx', 'ecx');
        a.mov('rdx', qword('rsp', offOrigArgsPtr));
      });

      t.loop((ctrl) => {
        t.asm((a) => a.cmp('ecx', 'esi'));
        t.je(copyDoneLbl);
        t.asm((a) => {
          a.mov('r10', qword({ base: 'rdx', index: 'rcx', scale: 8 }));
          a.mov(
            qword({
              base: 'r13',
              index: 'rcx',
              scale: 8,
              displacement: HOOK_HIT_HEADER_SIZE,
            }),
            'r10',
          );
          a.add('ecx', 1);
        });
        ctrl.continue();
      });

      t.bind(copyDoneLbl);
      t.asm((a) => {
        // hitPayloadSize = HOOK_HIT_HEADER_SIZE + argCount * 8 -> r8d
        a.mov('r8d', 'esi');
        a.shl('r8d', 3);
        a.add('r8d', HOOK_HIT_HEADER_SIZE);

        // HIT header: [len: u32, type: u8, reqId: u32]
        a.mov('eax', dword('rsp', offHookId));
        a.mov(dword('r12', 0), 'r8d');
        a.mov(dword('r12', 5), 'eax');

        // HIT payload: [subType=1, pad3, hookId, tid, argCount, args[]]
        a.mov(dword('r13', 0), HOOK_SUBTYPE.HIT);
        a.mov(dword('r13', 4), 'eax');
        a.mov(dword('r13', 8), 'r15d');
        a.mov(dword('r13', 12), 'esi');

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

      // Send HIT payload
      t.asm((a) => {
        a.mov('rcx', 'rbx');
        a.mov('rdx', 'r13');
        a.mov('r8d', dword('r12', 0));
        a.mov(qword('rsp', 0x20), 'r14');
      });
      t.load('r9', pWriteFile);
      t.call(ioExact);
      t.jeZeroEax(pipeFailLbl);

      // Command loop: 0..N CALL_ORIGINAL followed by RESUME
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

      // Pipe failed: clear TLS slot, close handle, fail open to trampoline
      t.bind(pipeFailLbl);
      t.asm((a) => {
        a.mov('ecx', options.tlsSlot);
        a.xor('edx', 'edx');
      });
      t.callImport(pTlsSetValue);
      t.asm((a) => a.mov('rcx', 'rbx'));
      t.callImport(pCloseHandle);

      t.bind(fallbackNoHandleLbl);
      t.asm((a) => {
        a.mov('rcx', 'rdi');
        a.mov('edx', 'esi');
        a.mov('r8', qword('rsp', offOrigArgsPtr));
      });
      t.call(callDynamic);
      if (floatReturn) {
        t.asm((a) => a.movq('rax', 'xmm0'));
      }

      t.bind(doneLbl);
      if (floatReturn) {
        t.asm((a) => a.movq('xmm0', 'rax'));
      }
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

export interface HookBridgeThunkOptions {
  /** Logical hook ID sent in every `HIT` / `ORIG_RESULT` frame. */
  readonly hookId: number;
  /** Relocated original function address (`hook.trampoline`). */
  readonly trampoline: bigint;
  /** Windows named pipe path shared by all hooks and threads for this manager. */
  readonly pipeName: string;
  /** Target-process TLS slot allocated once via `TlsAlloc()`. */
  readonly tlsSlot: number;
  /** Incoming Win64 argument types from the hooked `CFunction` signature. */
  readonly argTypes: readonly CTypeOrString[];
  /** Return type of the hooked `CFunction` (defaults to `'ptr'`). */
  readonly returns?: CTypeOrString;
}

/**
 * Builds a tiny per-hook entry stub (~60–90B) that captures incoming arguments
 * into a stack buffer and delegates all pipe/callback/fail-open logic to the
 * shared `hook:js_dispatch` thunk (installed once per PID/pipe/mask bucket).
 */
export function createHookBridgeThunk(
  options: HookBridgeThunkOptions,
): ThunkDef {
  const argTypes = [...options.argTypes];
  const argCount = argTypes.length;
  const mask = maskFromArgTypes(argTypes);
  const floatReturn = isFloatType(options.returns ?? 'ptr');
  const maxArgs = Math.max(8, argCount);
  const hookId = options.hookId >>> 0;

  const offArgs = 0x20;
  // rsp%16==8 at entry -> sub by 16*k + 8 keeps rsp%16==0 before calling dispatch.
  const argsBytes = align16(Math.max(8, argCount * 8));
  const frameSize = 0x28 + argsBytes; // 0x28 (shadow+align) + 16*k -> ≡ 8 (mod 16)

  const dispatchThunk = createHookDispatchThunk({
    pipeName: options.pipeName,
    tlsSlot: options.tlsSlot,
    mask,
    maxArgs,
    argTypes,
    floatReturn,
  });

  return defineThunk(
    `hook:js_bridge:${hookId}:${options.pipeName}:m${mask}`,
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
