import { X64Assembler, type X64Register64 } from 'exoproc-asm';
import { encodeFarRelay, encodeRel32Jump, FAR_RELAY_SIZE } from './linking.js';
import type { ThunkDef } from './types.js';

/** Emits a single `ret` (`C3`). */
export function buildRetBytes(): Uint8Array {
  const asm = new X64Assembler();
  asm.ret();
  return asm.finish();
}

/** Emits `ret imm16` (`C2 xx xx`) for callee-cleanup returns. */
export function buildRetImmBytes(stackBytes: number): Uint8Array {
  if (!Number.isInteger(stackBytes) || stackBytes < 0 || stackBytes > 0xffff) {
    throw new RangeError(
      `ret imm16 operand must be an integer in [0, 65535], got ${stackBytes}`,
    );
  }
  if (stackBytes === 0) return buildRetBytes();
  const out = new Uint8Array(3);
  out[0] = 0xc2;
  new DataView(out.buffer).setUint16(1, stackBytes, true);
  return out;
}

/** Emits `add rsp, N; ret` (using compact disp8 when `N <= 0x7F`). */
export function buildAddRspRetBytes(stackBytes: number): Uint8Array {
  if (!Number.isInteger(stackBytes) || stackBytes < 0) {
    throw new RangeError(
      `add rsp immediate must be a non-negative integer, got ${stackBytes}`,
    );
  }
  if (stackBytes === 0) return buildRetBytes();
  const asm = new X64Assembler();
  asm.add('rsp', stackBytes);
  asm.ret();
  return asm.finish();
}

/** Emits an infinite spin park gadget (`jmp $`, bytes `EB FE`). */
export function buildSpinBytes(): Uint8Array {
  return new Uint8Array([0xeb, 0xfe]);
}

/** Emits `push <reg>; ret` pivot gadget. */
export function buildPivotPushRetBytes(register: X64Register64): Uint8Array {
  const asm = new X64Assembler();
  asm.push(register);
  asm.ret();
  return asm.finish();
}

/** Emits `jmp <reg>` pivot gadget. */
export function buildPivotJmpRegBytes(register: X64Register64): Uint8Array {
  const asm = new X64Assembler();
  asm.jmpRegister(register);
  return asm.finish();
}

/** Emits a 5-byte relative jump (`E9 rel32`). */
export function buildJumpRel32Bytes(from: bigint, to: bigint): Uint8Array {
  return encodeRel32Jump(from, to);
}

/** Emits a 14-byte far indirect jump relay (`FF 25 00 00 00 00; dq target`). */
export function buildFarRelayBytes(target: bigint): Uint8Array {
  return encodeFarRelay(target);
}

/** Canonical deduplicated `ret` (`C3`) gadget definition. */
export function retThunk(): ThunkDef {
  return {
    key: 'ret:plain',
    kind: 'terminal',
    bytes: buildRetBytes(),
  };
}

/** Canonical deduplicated `ret imm16` gadget definition. */
export function retImmThunk(stackBytes: number): ThunkDef {
  const bytes = buildRetImmBytes(stackBytes);
  return {
    key:
      stackBytes === 0 ? 'ret:plain' : `ret:imm16:0x${stackBytes.toString(16)}`,
    kind: 'terminal',
    bytes,
  };
}

/** Canonical deduplicated `add rsp, N; ret` gadget definition. */
export function addRspRetThunk(stackBytes: number): ThunkDef {
  const bytes = buildAddRspRetBytes(stackBytes);
  return {
    key:
      stackBytes === 0
        ? 'ret:plain'
        : `ret:add_rsp:0x${stackBytes.toString(16)}`,
    kind: 'terminal',
    bytes,
  };
}

/** Canonical deduplicated `jmp $` (`EB FE`) park gadget definition. */
export function spinThunk(): ThunkDef {
  return {
    key: 'transfer:spin',
    kind: 'terminal',
    bytes: buildSpinBytes(),
  };
}

/** Canonical deduplicated `push <reg>; ret` pivot gadget definition. */
export function pivotPushRetThunk(register: X64Register64): ThunkDef {
  return {
    key: `pivot:push_ret:${register}`,
    kind: 'terminal',
    bytes: buildPivotPushRetBytes(register),
  };
}

/** Canonical deduplicated `jmp <reg>` pivot gadget definition. */
export function pivotJmpRegThunk(register: X64Register64): ThunkDef {
  return {
    key: `pivot:jmp_reg:${register}`,
    kind: 'terminal',
    bytes: buildPivotJmpRegBytes(register),
  };
}

/** Canonical deduplicated 14-byte far-jump relay definition. */
export function farRelayThunk(target: bigint): ThunkDef {
  const normalized = BigInt.asUintN(64, target);
  return {
    key: `transfer:far_relay:0x${normalized.toString(16)}`,
    kind: 'terminal',
    size: FAR_RELAY_SIZE,
    bytes: buildFarRelayBytes(normalized),
  };
}
