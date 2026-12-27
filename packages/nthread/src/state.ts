import { makeStub } from 'bun-xffi';
import type * as Native from 'bun-winapi';
import type { ThreadStubs } from './stubs.js';
import type { NThreadState } from './types.js';

export function serializeNThreadState(
  threadId: number,
  callRsp: bigint,
  savedContext: Native.ThreadContext,
  stubs: Partial<ThreadStubs>,
): NThreadState {
  return {
    threadId,
    callRsp: `0x${callRsp.toString(16)}`,
    savedContext: savedContext.toBase64(),
    stubs: {
      spinStub: `0x${stubs.spinStub!.address.toString(16)}`,
      pushRetStub: `0x${stubs.pushRetStub!.address.toString(16)}`,
      pushRetRegKey: stubs.pushRetRegKey as string,
      jumpStub: `0x${stubs.jumpStub!.address.toString(16)}`,
      jumpRegKey: stubs.jumpRegKey as string,
      retStub: `0x${stubs.retStub!.address.toString(16)}`,
      addRsp28RetStub: `0x${stubs.addRsp28RetStub!.address.toString(16)}`,
    },
  };
}

export function deserializeNThreadStubs(
  stateStubs: NThreadState['stubs'],
): ThreadStubs {
  return {
    spinStub: makeStub(BigInt(stateStubs.spinStub), [0xeb, 0xfe]),
    pushRetStub: makeStub(BigInt(stateStubs.pushRetStub)),
    pushRetRegKey: stateStubs.pushRetRegKey as any,
    jumpStub: makeStub(BigInt(stateStubs.jumpStub)),
    jumpRegKey: stateStubs.jumpRegKey as any,
    retStub: makeStub(BigInt(stateStubs.retStub), [0xc3]),
    addRsp28RetStub: makeStub(
      BigInt(stateStubs.addRsp28RetStub),
      [0x48, 0x83, 0xc4, 0x28, 0xc3],
    ),
  };
}
