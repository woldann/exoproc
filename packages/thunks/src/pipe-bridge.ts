import { byte, dword, qword } from 'exoproc-asm';
import { defineThunk } from './define.js';
import { retThunk } from './primitives.js';
import type { ThunkDef } from './types.js';

/** Matches `exoproc-utils` 9-byte wire constants (kept local so thunks stays zero-dep). */
export const PIPE_FRAME_HEADER_SIZE = 9;
export const PIPE_FRAME_TYPE = {
  RAW_REQ: 0x30,
  RAW_RES: 0x31,
  PING: 0xfe,
  PONG: 0xff,
} as const;

export const PIPE_OP = {
  EXIT: 0x00,
  READ_MEM: 0x01,
  WRITE_MEM: 0x02,
  ALLOC: 0x03,
  FREE: 0x04,
  PING_INFO: 0x05,
} as const;

export const PIPE_DEFAULT_PAYLOAD_CAP = 4096;

/**
 * Clean `memcpy` thunk using `cld; rep movsb` (`FC F3 A4`) preserving
 * non-volatile `rsi`/`rdi`.
 */
export function memCopyThunk(): ThunkDef {
  return defineThunk('mem:copy_bytes', (t) => {
    t.asm((a) => {
      a.push('rsi');
      a.push('rdi');
      a.mov('rdi', 'rcx');
      a.mov('rsi', 'rdx');
      a.mov('ecx', 'r8d');
    });
    t.raw([0xfc, 0xf3, 0xa4]); // cld; rep movsb
    t.asm((a) => {
      a.pop('rdi');
      a.pop('rsi');
    });
    t.exit(retThunk());
  });
}

/**
 * Reusable Win64 exact-length pipe/file IO loop thunk:
 * `int io_exact(HANDLE h=rcx, void* buf=rdx, uint32 len=r8d, void* fn=r9, uint32* out=[rsp+0x28])`
 * Shared across both `ReadFile` and `WriteFile` in any IPC bridge.
 */
export function ioExactThunk(): ThunkDef {
  return defineThunk('io:exact', (t) => {
    const okLbl = t.createLabel();
    const failLbl = t.createLabel();
    const doneLbl = t.createLabel();

    t.frame({ save: ['rbx', 'rsi', 'rdi', 'r12', 'r13'], shadow: 0x30 }, () => {
      // At entry: rsp%16==8. 5 pushes (0x28) + shadow (0x30) = 0x58 -> rsp%16==0.
      // Incoming arg5 ([entry_rsp+0x28]) sits at [rsp + 0x28 + 0x30 + 0x28] = [rsp + 0x80].
      t.asm((a) => {
        a.mov('rbx', 'rcx'); // hPipe
        a.mov('rsi', 'rdx'); // buf
        a.mov('edi', 'r8d'); // remaining
        a.mov('r12', 'r9'); // pReadFile / pWriteFile
        a.mov('r13', qword('rsp', 0x80)); // outBytes*
      });

      t.loop((ctrl) => {
        t.asm((a) => a.test('edi', 'edi'));
        t.je(okLbl);

        t.asm((a) => {
          a.mov('rcx', 'rbx');
          a.mov('rdx', 'rsi');
          a.mov('r8d', 'edi');
          a.mov('r9', 'r13');
          a.mov(qword('rsp', 0x20), 0); // lpOverlapped = NULL
          a.callRegister('r12');
        });
        t.jeZeroEax(failLbl);

        t.asm((a) => a.mov('eax', dword('r13', 0)));
        t.jeZeroEax(failLbl);

        t.asm((a) => {
          a.add('rsi', 'rax');
          a.sub('edi', 'eax');
        });
        ctrl.continue();
      });

      t.bind(okLbl);
      t.asm((a) => a.mov('eax', 1));
      t.jmp(doneLbl);

      t.bind(failLbl);
      t.asm((a) => a.xor('eax', 'eax'));

      t.bind(doneLbl);
    });
    t.exit(retThunk());
  });
}

export interface PipeBridgeOptions {
  /** Windows named pipe path (e.g. `\\\\.\\pipe\\exoproc_123`). */
  readonly pipeName: string;
  /** Maximum payload size accepted in bytes (default: 4096). */
  readonly payloadCap?: number;
}

/**
 * Builds a modular, `exoproc-utils` 9-byte-compatible NamedPipe bridge thunk
 * composed from shared `ioExactThunk()` and `memCopyThunk()` dependencies.
 *
 * Requires imports:
 * - `kernel32!CreateFileA`
 * - `kernel32!ReadFile`
 * - `kernel32!WriteFile`
 * - `kernel32!CloseHandle`
 * - `kernel32!VirtualAlloc`
 * - `kernel32!VirtualFree`
 * - `kernel32!GetCurrentProcessId`
 */
export function createPipeBridgeThunk(options: PipeBridgeOptions): ThunkDef {
  const payloadCap = options.payloadCap ?? PIPE_DEFAULT_PAYLOAD_CAP;
  if (!Number.isInteger(payloadCap) || payloadCap < 32) {
    throw new RangeError(
      `payloadCap must be an integer >= 32, got ${payloadCap}`,
    );
  }
  const ioExact = ioExactThunk();
  const memCopy = memCopyThunk();

  return defineThunk(
    `ipc:pipe_bridge:${options.pipeName}:${payloadCap}`,
    (t) => {
      const pipeName = t.asciiZ(options.pipeName);
      const hdr = t.buffer(16);
      const bytesIo = t.buffer(8);
      const payload = t.buffer(payloadCap);

      const pCreateFileA = t.import('kernel32!CreateFileA');
      const pReadFile = t.import('kernel32!ReadFile');
      const pWriteFile = t.import('kernel32!WriteFile');
      const pCloseHandle = t.import('kernel32!CloseHandle');
      const pVirtualAlloc = t.import('kernel32!VirtualAlloc');
      const pVirtualFree = t.import('kernel32!VirtualFree');
      const pGetPid = t.import('kernel32!GetCurrentProcessId');

      const exitLbl = t.createLabel();
      const closeLbl = t.createLabel();
      const dispatchLbl = t.createLabel();
      const onPingLbl = t.createLabel();
      const onRawReqLbl = t.createLabel();
      const opExitLbl = t.createLabel();
      const opReadLbl = t.createLabel();
      const opWriteLbl = t.createLabel();
      const opAllocLbl = t.createLabel();
      const opFreeLbl = t.createLabel();
      const opPidLbl = t.createLabel();
      const sendResLbl = t.createLabel();
      const sendDoneLbl = t.createLabel();

      // 5 pushes (0x28) + 0x40 = 0x68 + 8 (ret) = 0x70 (112, multiple of 16!)
      t.frame(
        { save: ['rbx', 'r12', 'r13', 'r14', 'r15'], shadow: 0x40 },
        () => {
          t.lea('r12', hdr);
          t.lea('r13', payload);
          t.lea('r14', bytesIo);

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
          t.je(exitLbl);
          t.asm((a) => a.mov('rbx', 'rax'));

          t.loop((ctrl) => {
            // Read 9-byte wire frame header
            t.asm((a) => {
              a.mov('rcx', 'rbx');
              a.mov('rdx', 'r12');
              a.mov('r8d', PIPE_FRAME_HEADER_SIZE);
              a.mov(qword('rsp', 0x20), 'r14');
            });
            t.load('r9', pReadFile);
            t.call(ioExact);
            t.jeZeroEax(closeLbl);

            // Read optional payload if 0 < len <= payloadCap
            t.asm((a) => {
              a.mov('r8d', dword('r12', 0));
              a.test('r8d', 'r8d');
            });
            t.je(dispatchLbl);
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

            t.bind(dispatchLbl);
            t.asm((a) => {
              a.movzx('eax', byte('r12', 4));
              a.cmp('eax', PIPE_FRAME_TYPE.PING);
            });
            t.je(onPingLbl);
            t.asm((a) => a.cmp('eax', PIPE_FRAME_TYPE.RAW_REQ));
            t.je(onRawReqLbl);
            ctrl.continue();

            // PING -> PONG
            t.bind(onPingLbl);
            t.asm((a) => {
              a.mov('eax', PIPE_FRAME_TYPE.PONG);
              a.movByteToMemory(byte('r12', 4), 'rax');
              a.mov(dword('r12', 0), 0);
            });
            t.jmp(sendResLbl);

            // RAW_REQ dispatch by payload[0]
            t.bind(onRawReqLbl);
            t.asm((a) => {
              a.movzx('eax', byte('r13', 0));
              a.cmp('eax', PIPE_OP.EXIT);
            });
            t.je(opExitLbl);
            t.asm((a) => a.cmp('eax', PIPE_OP.READ_MEM));
            t.je(opReadLbl);
            t.asm((a) => a.cmp('eax', PIPE_OP.WRITE_MEM));
            t.je(opWriteLbl);
            t.asm((a) => a.cmp('eax', PIPE_OP.ALLOC));
            t.je(opAllocLbl);
            t.asm((a) => a.cmp('eax', PIPE_OP.FREE));
            t.je(opFreeLbl);
            t.asm((a) => a.cmp('eax', PIPE_OP.PING_INFO));
            t.je(opPidLbl);
            ctrl.continue();

            // OP_EXIT: reply empty RAW_RES then close
            t.bind(opExitLbl);
            t.asm((a) => {
              a.mov('eax', PIPE_FRAME_TYPE.RAW_RES);
              a.movByteToMemory(byte('r12', 4), 'rax');
              a.mov(dword('r12', 0), 0);
              a.mov('rcx', 'rbx');
              a.mov('rdx', 'r12');
              a.mov('r8d', PIPE_FRAME_HEADER_SIZE);
              a.mov(qword('rsp', 0x20), 'r14');
            });
            t.load('r9', pWriteFile);
            t.call(ioExact);
            t.jmp(closeLbl);

            // OP_READ_MEM: [u8=1][u64 addr][u32 size] -> RAW_RES(size bytes)
            t.bind(opReadLbl);
            t.asm((a) => {
              a.mov('r15d', dword('r13', 9));
              a.cmp('r15d', payloadCap);
            });
            t.ja(closeLbl);
            t.asm((a) => {
              a.mov('rdx', qword('r13', 1));
              a.mov('rcx', 'r13');
              a.mov('r8d', 'r15d');
            });
            t.call(memCopy);
            t.asm((a) => {
              a.mov('eax', PIPE_FRAME_TYPE.RAW_RES);
              a.movByteToMemory(byte('r12', 4), 'rax');
              a.mov(dword('r12', 0), 'r15d');
            });
            t.jmp(sendResLbl);

            // OP_WRITE_MEM: [u8=2][u64 addr][u32 size][bytes...] -> RAW_RES(0)
            t.bind(opWriteLbl);
            t.asm((a) => {
              a.mov('r8d', dword('r13', 9));
              a.cmp('r8d', payloadCap - 13);
            });
            t.ja(closeLbl);
            t.asm((a) => {
              a.mov('rcx', qword('r13', 1));
              a.lea('rdx', qword('r13', 13));
            });
            t.call(memCopy);
            t.asm((a) => {
              a.mov('eax', PIPE_FRAME_TYPE.RAW_RES);
              a.movByteToMemory(byte('r12', 4), 'rax');
              a.mov(dword('r12', 0), 0);
            });
            t.jmp(sendResLbl);

            // OP_ALLOC: [u8=3][u32 size][u32 prot] -> RAW_RES([u64 addr])
            t.bind(opAllocLbl);
            t.asm((a) => {
              a.xor('ecx', 'ecx');
              a.mov('edx', dword('r13', 1));
              a.mov('r8d', 0x3000); // MEM_COMMIT | MEM_RESERVE
              a.mov('r9d', dword('r13', 5));
            });
            t.callImport(pVirtualAlloc);
            t.asm((a) => {
              a.mov(qword('r13', 0), 'rax');
              a.mov('eax', PIPE_FRAME_TYPE.RAW_RES);
              a.movByteToMemory(byte('r12', 4), 'rax');
              a.mov(dword('r12', 0), 8);
            });
            t.jmp(sendResLbl);

            // OP_FREE: [u8=4][u64 addr] -> RAW_RES([u8 ok])
            t.bind(opFreeLbl);
            t.asm((a) => {
              a.mov('rcx', qword('r13', 1));
              a.xor('edx', 'edx');
              a.mov('r8d', 0x8000); // MEM_RELEASE
            });
            t.callImport(pVirtualFree);
            t.asm((a) => {
              a.movByteToMemory(byte('r13', 0), 'rax');
              a.mov('eax', PIPE_FRAME_TYPE.RAW_RES);
              a.movByteToMemory(byte('r12', 4), 'rax');
              a.mov(dword('r12', 0), 1);
            });
            t.jmp(sendResLbl);

            // OP_PING_INFO: [u8=5] -> RAW_RES([u32 pid])
            t.bind(opPidLbl);
            t.callImport(pGetPid);
            t.asm((a) => {
              a.mov(dword('r13', 0), 'eax');
              a.mov('eax', PIPE_FRAME_TYPE.RAW_RES);
              a.movByteToMemory(byte('r12', 4), 'rax');
              a.mov(dword('r12', 0), 4);
            });

            // Send header (9B) + optional payload
            t.bind(sendResLbl);
            t.asm((a) => {
              a.mov('rcx', 'rbx');
              a.mov('rdx', 'r12');
              a.mov('r8d', PIPE_FRAME_HEADER_SIZE);
              a.mov(qword('rsp', 0x20), 'r14');
            });
            t.load('r9', pWriteFile);
            t.call(ioExact);
            t.jeZeroEax(closeLbl);

            t.asm((a) => {
              a.mov('r8d', dword('r12', 0));
              a.test('r8d', 'r8d');
            });
            t.je(sendDoneLbl);
            t.asm((a) => {
              a.mov('rcx', 'rbx');
              a.mov('rdx', 'r13');
              a.mov(qword('rsp', 0x20), 'r14');
            });
            t.load('r9', pWriteFile);
            t.call(ioExact);
            t.jeZeroEax(closeLbl);

            t.bind(sendDoneLbl);
          });

          t.bind(closeLbl);
          t.asm((a) => a.mov('rcx', 'rbx'));
          t.callImport(pCloseHandle);

          t.bind(exitLbl);
          t.asm((a) => a.xor('eax', 'eax'));
        },
      );
      t.exit(retThunk());
    },
  );
}
