import {
  parseCallResult,
  resolveAddress,
  type CCallResult,
  type CFunction,
} from 'bun-xffi';
import { addRspRetThunk } from 'exoproc-thunks';
import type * as Native from 'bun-winapi';

export function encodeU64LE(value: bigint): Buffer {
  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64LE(value);
  return buf;
}

export function getStackArgThunk(nStack: number) {
  const stackBytes = 0x28 + nStack * 8;
  return addRspRetThunk(stackBytes);
}

export function encodeStackArg(argType: string, value: unknown): Buffer {
  const slotBuf = Buffer.alloc(8, 0);
  if (argType === 'f32') {
    slotBuf.writeFloatLE(Number(value), 0);
  } else if (argType === 'f64') {
    slotBuf.writeDoubleLE(Number(value), 0);
  } else {
    slotBuf.writeBigUInt64LE(
      typeof value === 'bigint'
        ? BigInt.asUintN(64, value)
        : BigInt(resolveAddress(value as any)),
    );
  }
  return slotBuf;
}

function setArgGpr(
  ctx: Native.ThreadContext,
  index: number,
  bits: bigint,
): void {
  if (index === 0) ctx.Rcx = bits;
  else if (index === 1) ctx.Rdx = bits;
  else if (index === 2) ctx.R8 = bits;
  else ctx.R9 = bits;
}

export function packRegisterArgs(
  ctx: Native.ThreadContext,
  normalizedArgTypes: string[],
  args: unknown[],
): void {
  for (let i = 0; i < Math.min(args.length, 4); i++) {
    const argType = normalizedArgTypes[i] ?? 'ptr';
    const value = args[i];
    if (argType === 'f32') {
      const n = Number(value);
      ctx.setXmmFloat(i as 0 | 1 | 2 | 3, n);
      const buf = Buffer.allocUnsafe(4);
      buf.writeFloatLE(n, 0);
      setArgGpr(ctx, i, BigInt(buf.readUInt32LE(0)));
    } else if (argType === 'f64') {
      const n = Number(value);
      ctx.setXmmDouble(i as 0 | 1 | 2 | 3, n);
      const buf = Buffer.allocUnsafe(8);
      buf.writeDoubleLE(n, 0);
      setArgGpr(ctx, i, buf.readBigUInt64LE(0));
    } else {
      const bits =
        typeof value === 'bigint'
          ? BigInt.asUintN(64, value)
          : BigInt(resolveAddress(value as any));
      setArgGpr(ctx, i, bits);
    }
  }
}

export function decodeCallResult(
  ctx: Native.ThreadContext,
  returnsType: string,
  rawReturns: CFunction['returns'],
  expectedRsp: bigint,
): CCallResult {
  const finalRsp = BigInt(ctx.Rsp);
  const finalRax = BigInt(ctx.Rax);

  if (expectedRsp !== 0n && finalRsp !== expectedRsp) {
    console.warn(
      `Stack mismatch after call! Expected RSP: 0x${expectedRsp.toString(16)}, Actual: 0x${finalRsp.toString(16)}`,
    );
  }

  if (returnsType === 'f32') return ctx.getXmmFloat(0);
  if (returnsType === 'f64') return ctx.getXmmDouble(0);
  return parseCallResult(finalRax, rawReturns);
}
