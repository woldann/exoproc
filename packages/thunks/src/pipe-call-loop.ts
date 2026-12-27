import { byte, dword, qword } from 'exoproc-asm';
import { buildCallThunkBytes } from './call-bytes.js';
import { defineThunk } from './define.js';
import {
  HOOK_ACTION,
  HOOK_CALL_HEADER_SIZE,
  HOOK_FRAME_TYPE,
  HOOK_ORIG_RESULT_SIZE,
  HOOK_SUBTYPE,
} from './hook-bridge.js';
import { ioExactThunk, PIPE_FRAME_HEADER_SIZE } from './pipe-bridge.js';
import { retThunk } from './primitives.js';
import type { ThunkDef } from './types.js';

function align16(value: number): number {
  return (value + 15) & ~15;
}

export interface PipeCallLoopThunkOptions {
  /** Windows named pipe path (e.g. `\\\\.\\pipe\\exoproc_call_123`). */
  readonly pipeName: string;
  /** Maximum argument count supported per RPC call (default: `8`). */
  readonly maxArgs?: number;
}

/**
 * Standalone, zero-`nthread` NamedPipe RPC call loop thunk.
 *
 * Uses the **exact same** wire framing & `HOOK_ACTION.CALL (0x02)` /
 * `HOOK_ACTION.RESUME (0x00)` commands as `createHookDispatchThunk`:
 * 1. Connects to `pipeName` via `CreateFileA`.
 * 2. Loops reading `[len, type, reqId]` + payload:
 *    - `CALL (0x02)`: invokes `fnAddress(args[])` via shared `call:dynamic:m0:call`
 *      and writes back `CALL_RESULT (0x03)` (24 B).
 *    - `RESUME (0x00)`: closes pipe handle and returns `returnValue` cleanly.
 *
 * Can be entered once via `NThread` (zero `CreateThread`) or via `CreateThread`
 * (leaves the target UI thread unparked).
 */
export function createPipeCallLoopThunk(
  options: PipeCallLoopThunkOptions,
): ThunkDef {
  const maxArgs = Math.max(8, options.maxArgs ?? 8);
  const payloadCap = align16(Math.max(32, HOOK_CALL_HEADER_SIZE + maxArgs * 8));

  // Stack layout after 6 pushes (0x30B) + sub rsp, frameSize:
  // At entry rsp%16==8, 6 pushes keep rsp%16==8, so frameSize ≡ 8 (mod 16)
  // gives rsp%16==0 before every call.
  const offBytesIo = 0x28;
  const offHdr = 0x30;
  const offPayload = 0x40;
  const frameSize = align16(offPayload + payloadCap) + 8;

  const ioExact = ioExactThunk();
  const callDynamicGpr: ThunkDef = {
    key: 'call:dynamic:m0:call',
    kind: 'callable',
    bytes: buildCallThunkBytes({
      signature: { returns: 'u64', args: [] },
    }),
  };

  return defineThunk(
    `ipc:pipe_call_loop:${options.pipeName}:a${maxArgs}`,
    (t) => {
      const pipeName = t.asciiZ(options.pipeName);
      const pCreateFileA = t.import('kernel32!CreateFileA');
      const pReadFile = t.import('kernel32!ReadFile');
      const pWriteFile = t.import('kernel32!WriteFile');
      const pCloseHandle = t.import('kernel32!CloseHandle');

      const closeLbl = t.createLabel();
      const failLbl = t.createLabel();
      const onCallLbl = t.createLabel();
      const exitLbl = t.createLabel();

      t.asm((a) => {
        a.push('rbx');
        a.push('rsi');
        a.push('rdi');
        a.push('r12');
        a.push('r13');
        a.push('r14');
        a.sub('rsp', frameSize);

        a.lea('r12', qword('rsp', offHdr));
        a.lea('r13', qword('rsp', offPayload));
        a.lea('r14', qword('rsp', offBytesIo));
        a.xor('esi', 'esi');
      });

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
      t.asm((a) => a.mov('rbx', 'rax'));

      // Command loop: 0..N CALL(0x02) followed by RESUME(0x00)
      t.loop((ctrl) => {
        t.asm((a) => {
          a.mov('rcx', 'rbx');
          a.mov('rdx', 'r12');
          a.mov('r8d', PIPE_FRAME_HEADER_SIZE);
          a.mov(qword('rsp', 0x20), 'r14');
        });
        t.load('r9', pReadFile);
        t.call(ioExact);
        t.jeZeroEax(closeLbl);

        t.asm((a) => {
          a.mov('r8d', dword('r12', 0));
          a.test('r8d', 'r8d');
        });
        t.je(closeLbl);
        t.asm((a) => a.cmp('r8d', payloadCap));
        t.ja(closeLbl);

        t.asm((a) => {
          a.mov('rcx', 'rbx');
          a.mov('rdx', 'r13');
          a.mov(qword('rsp', 0x20), 'r14');
        });
        t.load('r9', pReadFile);
        t.call(ioExact);
        t.jeZeroEax(closeLbl);

        t.asm((a) => {
          a.movzx('eax', byte('r13', 0));
          a.cmp('eax', HOOK_ACTION.CALL);
        });
        t.je(onCallLbl);

        // RESUME(0x00): return payload.returnValue cleanly
        t.asm((a) => a.mov('rsi', qword('r13', 8)));
        t.jmp(closeLbl);

        // CALL(0x02): callDynamicGpr(fnAddress, argCount, args[])
        t.bind(onCallLbl);
        t.asm((a) => {
          a.mov('edi', dword('r12', 5)); // echo reqId
          a.mov('rcx', qword('r13', 8)); // fnAddress
          a.mov('edx', dword('r13', 4)); // argCount
          a.lea('r8', qword('r13', HOOK_CALL_HEADER_SIZE));
        });
        t.call(callDynamicGpr);

        t.asm((a) => {
          a.mov(qword('r13', 16), 'rax');
          a.mov(dword('r13', 0), HOOK_SUBTYPE.CALL_RESULT);
          a.mov(dword('r13', 4), 'edi');
          a.mov(dword('r13', 8), 0);
          a.mov(dword('r13', 12), 0);

          a.mov(dword('r12', 0), HOOK_ORIG_RESULT_SIZE);
          a.mov(dword('r12', 5), 'edi');
          a.mov('eax', HOOK_FRAME_TYPE.CALLBACK_REQ);
          a.movByteToMemory(byte('r12', 4), 'rax');

          a.mov('rcx', 'rbx');
          a.mov('rdx', 'r12');
          a.mov('r8d', PIPE_FRAME_HEADER_SIZE);
          a.mov(qword('rsp', 0x20), 'r14');
        });
        t.load('r9', pWriteFile);
        t.call(ioExact);
        t.jeZeroEax(closeLbl);

        t.asm((a) => {
          a.mov('rcx', 'rbx');
          a.mov('rdx', 'r13');
          a.mov('r8d', HOOK_ORIG_RESULT_SIZE);
          a.mov(qword('rsp', 0x20), 'r14');
        });
        t.load('r9', pWriteFile);
        t.call(ioExact);
        t.jeZeroEax(closeLbl);
        ctrl.continue();
      });

      t.bind(closeLbl);
      t.asm((a) => a.mov('rcx', 'rbx'));
      t.callImport(pCloseHandle);
      t.asm((a) => a.mov('rax', 'rsi'));
      t.jmp(exitLbl);

      t.bind(failLbl);
      t.asm((a) => a.xor('eax', 'eax'));

      t.bind(exitLbl);
      t.asm((a) => {
        a.add('rsp', frameSize);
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
