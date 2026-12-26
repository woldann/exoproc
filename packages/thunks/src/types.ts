import type {
  AddressLike,
  CFunction,
  CMachineCode,
  CTypeOrString,
  ICallableMemoryAccessor,
} from 'bun-xffi';
import type { CallInvokeStyle } from './call-bytes.js';

/** Behavioral role of a registered thunk inside the target address space. */
export type ThunkKind = 'callable' | 'terminal' | 'data';

/**
 * Minimal remote memory interface required by `ThunkRegistry`.
 * Decouples thunk deduplication, dependency tracking, and linking from any
 * specific accessor implementation so tests run purely in-memory on Linux.
 */
export interface ThunkMemoryAdapter {
  /** Allocates executable/writable memory, honoring `near` (±2GB) when supplied. */
  alloc(size: number, near?: bigint): Promise<bigint>;
  /** Writes bytes to `address`. */
  write(address: bigint, bytes: Uint8Array): Promise<void>;
  /** Releases a previously allocated thunk region. */
  free(address: bigint): Promise<boolean>;
}

/** Context handed to `ThunkDef.build()` once dependencies and base address are ready. */
export interface ThunkBuildContext {
  readonly baseAddress: bigint;
  /** Returns the resolved remote address of a dependency declared in `requires`. */
  addrOf(dep: string | ThunkDef): bigint;
  /** Resolves an external import specifier (e.g. `'kernel32!CreateFileA'`). */
  resolveImport(spec: string): bigint;
}

/** Optional resolver that discovers an already-resident gadget address (0B alloc). */
export type ThunkGadgetResolver = (
  def: ThunkDef,
  near?: bigint,
) => Promise<bigint | undefined> | bigint | undefined;

/** Optional resolver for external import symbols used by `t.import(spec)`. */
export type ThunkImportResolver = (
  spec: string,
) => Promise<bigint | undefined> | bigint | undefined;

/** Declarative, deduplicated thunk module with optional dependencies. */
export interface ThunkDef {
  /** Canonical semantic key (e.g. `'ret:add_rsp:0x28'`, `'call:dynamic:m0'`). */
  readonly key: string;
  readonly kind: ThunkKind;
  /** Static bytes for leaf/gadget thunks. Omit when using `build`. */
  readonly bytes?: Uint8Array;
  /** Allocated byte size (required when using `build` if different from `bytes.length`). */
  readonly size?: number;
  /** Thunks that must already be resident before this thunk is built/linked. */
  readonly requires?: readonly ThunkDef[];
  /** Custom builder invoked once `baseAddress` and all `requires` addresses are known. */
  build?(ctx: ThunkBuildContext): Uint8Array;
}

export interface EnsureThunkOptions {
  /**
   * Optional anchor address requiring the resolved thunk to sit within signed
   * 32-bit RIP-relative range (±2GB) of `near`.
   */
  readonly near?: AddressLike | bigint;
  /**
   * When `true` (default), increments `refCount` so the thunk stays pinned
   * until the returned handle's `release()` is called.
   */
  readonly retain?: boolean;
  /** Optional per-call import address overrides for `t.import(spec)`. */
  readonly imports?: Readonly<Record<string, AddressLike | bigint>>;
}

export interface RegisterPreboundOptions {
  readonly kind?: ThunkKind;
  readonly size?: number;
}

/** Handle representing one retained reference to an installed/prebound thunk. */
export interface ThunkHandle {
  readonly key: string;
  readonly kind: ThunkKind;
  readonly address: bigint;
  readonly size: number;
  readonly prebound: boolean;
  readonly released: boolean;
  release(): Promise<void>;
}

export interface ThunkRegistryStats {
  readonly total: number;
  readonly prebound: number;
  readonly allocated: number;
  readonly inFlight: number;
  readonly totalAllocatedBytes: number;
}

/** The ABI shape a thunk adapts without requiring a callable local address. */
export interface ThunkSignature {
  readonly returns: CTypeOrString;
  readonly args: readonly CTypeOrString[];
}

/** A machine-code thunk installed in one accessor's target process. */
export interface InstalledThunk {
  readonly accessor: ICallableMemoryAccessor;
  readonly machineCode: CMachineCode;
  readonly address: number;
  readonly fn: CFunction;
  readonly handle: ThunkHandle;
}

export type CallThunkMode = 'dynamic' | 'bound' | 'packed';

interface InstallCallThunkBase {
  readonly signature: ThunkSignature;
}

export interface InstallDynamicCallThunkOptions extends InstallCallThunkBase {
  readonly mode: 'dynamic';
  readonly invokeStyle?: CallInvokeStyle;
}

export interface InstallBoundCallThunkOptions extends InstallCallThunkBase {
  readonly mode: 'bound';
  /** Must be valid in the accessor's target process. */
  readonly target: AddressLike;
  readonly invokeStyle?: CallInvokeStyle;
}

export interface InstallPackedCallThunkOptions extends InstallCallThunkBase {
  readonly mode: 'packed';
}

export type InstallCallThunkOptions =
  | InstallDynamicCallThunkOptions
  | InstallBoundCallThunkOptions
  | InstallPackedCallThunkOptions;

export interface AllocateCallPayloadOptions {
  readonly values: readonly (number | bigint)[];
  /**
   * Required by dynamic/packed call thunks and omitted by bound thunks. Must
   * be an address in the installed thunk's target process.
   */
  readonly target?: AddressLike;
}

/** A remotely allocated call payload and the arguments needed to invoke it. */
export interface AllocatedCallPayload {
  readonly address: number;
  readonly byteLength: number;
  readonly callArgs: readonly (number | bigint)[];
  readonly isDisposed: boolean;
  dispose(): Promise<void>;
}

export interface InstalledCallThunk extends InstalledThunk {
  readonly mode: CallThunkMode;
  readonly signature: ThunkSignature;
  allocatePayload(
    options: AllocateCallPayloadOptions,
  ): Promise<AllocatedCallPayload>;
}

export interface InstallCaptureArgsThunkOptions {
  readonly args: readonly CTypeOrString[];
}

export interface InstalledCaptureArgsThunk extends InstalledThunk {
  readonly args: readonly CTypeOrString[];
}

export interface InstallCaptureHookThunkOptions {
  readonly args: readonly CTypeOrString[];
  readonly destination: AddressLike;
  /**
   * Optional reusable collector. It must have been installed through the same
   * accessor and have the exact same argument signature.
   */
  readonly collector?: InstalledCaptureArgsThunk;
}

export interface InstalledCaptureHookThunk extends InstalledThunk {
  readonly args: readonly CTypeOrString[];
  readonly destination: number;
  readonly collector: InstalledCaptureArgsThunk;
}
