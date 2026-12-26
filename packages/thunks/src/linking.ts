import type { X64ExternalRelocation } from 'exoproc-asm';

export const REL32_MIN = -0x80000000n;
export const REL32_MAX = 0x7fffffffn;

/** Size of a relative 5-byte jump (`E9 rel32`) or call (`E8 rel32`). */
export const REL32_INSN_SIZE = 5;

/** Size of a 14-byte absolute RIP-relative indirect jump relay. */
export const FAR_RELAY_SIZE = 14;

/**
 * Checks whether `target` is reachable from `nextRip` via a signed 32-bit
 * RIP-relative displacement.
 */
export function isWithinRel32(nextRip: bigint, target: bigint): boolean {
  const delta = target - nextRip;
  return delta >= REL32_MIN && delta <= REL32_MAX;
}

function encodeRel32Opcode(
  opcode: 0xe8 | 0xe9,
  from: bigint,
  to: bigint,
): Uint8Array {
  const nextRip = from + BigInt(REL32_INSN_SIZE);
  const delta = to - nextRip;
  if (delta < REL32_MIN || delta > REL32_MAX) {
    throw new RangeError(
      `Target 0x${to.toString(16)} is outside rel32 range from 0x${from.toString(16)} (delta=${delta.toString()})`,
    );
  }
  const out = new Uint8Array(REL32_INSN_SIZE);
  out[0] = opcode;
  new DataView(out.buffer).setInt32(1, Number(delta), true);
  return out;
}

/** Encodes a 5-byte `jmp rel32` (`E9 xx xx xx xx`) from `from` to `to`. */
export function encodeRel32Jump(from: bigint, to: bigint): Uint8Array {
  return encodeRel32Opcode(0xe9, from, to);
}

/** Encodes a 5-byte `call rel32` (`E8 xx xx xx xx`) from `from` to `to`. */
export function encodeRel32Call(from: bigint, to: bigint): Uint8Array {
  return encodeRel32Opcode(0xe8, from, to);
}

/**
 * Encodes a 14-byte far-jump relay:
 * `jmp qword ptr [rip + 0]; dq target`.
 */
export function encodeFarRelay(target: bigint): Uint8Array {
  const out = new Uint8Array(FAR_RELAY_SIZE);
  out[0] = 0xff;
  out[1] = 0x25;
  // bytes 2..5 stay 0 (disp32 = 0 -> target immediately follows the instruction)
  new DataView(out.buffer).setBigUint64(6, BigInt.asUintN(64, target), true);
  return out;
}

/**
 * Patches `absolute64` and `rip-relative32` external relocations emitted by
 * `X64Assembler` once the block's final `baseAddress` is known.
 */
export function linkX64<Target>(
  bytes: Uint8Array,
  baseAddress: bigint,
  relocations: readonly X64ExternalRelocation<Target>[],
  resolveTarget: (target: Target) => bigint,
): Uint8Array {
  const linked = new Uint8Array(bytes);
  const view = new DataView(
    linked.buffer,
    linked.byteOffset,
    linked.byteLength,
  );

  for (const rel of relocations) {
    const targetAddr = resolveTarget(rel.target);
    if (rel.encoding === 'absolute64') {
      if (rel.offset < 0 || rel.offset + 8 > linked.length) {
        throw new RangeError(
          `absolute64 relocation at offset ${rel.offset} exceeds buffer length ${linked.length}`,
        );
      }
      view.setBigUint64(rel.offset, BigInt.asUintN(64, targetAddr), true);
      continue;
    }

    if (rel.offset < 0 || rel.offset + 4 > linked.length) {
      throw new RangeError(
        `rip-relative32 relocation at offset ${rel.offset} exceeds buffer length ${linked.length}`,
      );
    }
    const nextRip = baseAddress + BigInt(rel.offset + 4);
    const delta = targetAddr - nextRip;
    if (delta < REL32_MIN || delta > REL32_MAX) {
      throw new RangeError(
        `rip-relative32 target 0x${targetAddr.toString(16)} is out of range from 0x${nextRip.toString(16)} (delta=${delta.toString()})`,
      );
    }
    view.setInt32(rel.offset, Number(delta), true);
  }

  return linked;
}
