export {
  assertValidMask,
  CALL_REGISTER_SLOTS,
  CALL_VARIANT_COUNT,
  GPR_FOR_SLOT,
  XMM_FOR_SLOT,
  gprForSlot,
  maskFromArgTypes,
  xmmForSlot,
  type Operand,
} from './abi.js';
export type { X64Register64, X64XmmRegister } from 'exoproc-asm';
export {
  encodeFarRelay,
  encodeRel32Call,
  encodeRel32Jump,
  FAR_RELAY_SIZE,
  isWithinRel32,
  linkX64,
  REL32_INSN_SIZE,
  REL32_MAX,
  REL32_MIN,
} from './linking.js';
export {
  addRspRetThunk,
  buildAddRspRetBytes,
  buildFarRelayBytes,
  buildJumpRel32Bytes,
  buildPivotJmpRegBytes,
  buildPivotPushRetBytes,
  buildRetBytes,
  buildRetImmBytes,
  buildSpinBytes,
  farRelayThunk,
  pivotJmpRegThunk,
  pivotPushRetThunk,
  retImmThunk,
  retThunk,
  spinThunk,
} from './primitives.js';
export {
  buildCallBytes,
  buildCallThunkBytes,
  createCallThunk,
  type BuildCallThunkOptions,
  type CallInvokeStyle,
} from './call-bytes.js';
export {
  buildCaptureArgsBytes,
  buildCaptureArgsThunkBytes,
  createCaptureArgsThunk,
  buildFixedCaptureArgsBytes,
  buildCaptureAdapterThunkBytes,
  createCaptureAdapterThunk,
  type BuildCaptureAdapterThunkOptions,
} from './capture-args.js';
