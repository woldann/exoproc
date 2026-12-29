export { defineThunk, ThunkBuilder } from './define.js';
export type {
  DefineThunkOptions,
  ThunkDataSlot,
  ThunkFrameOptions,
  ThunkImportSlot,
  ThunkLabel,
  ThunkLoopControl,
} from './define.js';
export {
  createPipeBridgeThunk,
  ioExactThunk,
  memCopyThunk,
  PIPE_DEFAULT_PAYLOAD_CAP,
  PIPE_FRAME_HEADER_SIZE,
  PIPE_FRAME_TYPE,
  PIPE_OP,
} from './pipe-bridge.js';
export type { PipeBridgeOptions } from './pipe-bridge.js';
export { createPipeCallLoopThunk } from './pipe-call-loop.js';
export type { PipeCallLoopThunkOptions } from './pipe-call-loop.js';
export {
  createCriticalSectionLockThunk,
  createCriticalSectionUnlockThunk,
  createHookBridgeThunk,
  createHookDispatchThunk,
  createHookPipeThunk,
  HOOK_ACTION,
  HOOK_CALL_HEADER_SIZE,
  HOOK_CALL_ORIG_HEADER_SIZE,
  HOOK_FRAME_TYPE,
  HOOK_HIT_SIZE,
  HOOK_ORIG_RESULT_SIZE,
  HOOK_RESUME_SIZE,
  HOOK_SUBTYPE,
} from './hook-bridge.js';
export type {
  HookBridgeBaseOptions,
  HookBridgeThunkOptions,
  HookConcurrencyMode,
  HookDispatchThunkOptions,
  HookPipeThunkOptions,
} from './hook-bridge.js';
export {
  installCallThunk,
  installCaptureArgsThunk,
  installCaptureHookThunk,
  packCallArgs,
} from './call.js';
export {
  clearProcessThunkRegistry,
  createAccessorMemoryAdapter,
  getThunkRegistry,
  installMachineCode,
  registerGlobalPrebound,
  registerModulePrebound,
  registerMachineCode,
  ThunkRegistry,
  type ThunkRegistryOptions,
} from './registry.js';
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
export type {
  AllocateCallPayloadOptions,
  AllocatedCallPayload,
  CallThunkMode,
  EnsureThunkOptions,
  InstallCallThunkOptions,
  InstallDynamicCallThunkOptions,
  InstallBoundCallThunkOptions,
  InstallPackedCallThunkOptions,
  InstalledCallThunk,
  InstallCaptureArgsThunkOptions,
  InstalledCaptureArgsThunk,
  InstallCaptureHookThunkOptions,
  InstalledCaptureHookThunk,
  InstalledThunk,
  RegisterPreboundOptions,
  ThunkBuildContext,
  ThunkDef,
  ThunkGadgetResolver,
  ThunkHandle,
  ThunkImportResolver,
  ThunkKind,
  ThunkMemoryAdapter,
  ThunkRegistryStats,
  ThunkSignature,
} from './types.js';
