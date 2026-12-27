import * as Native from 'bun-winapi';
import {
  addRspRetThunk,
  pivotJmpRegThunk,
  pivotPushRetThunk,
  registerModulePrebound,
  retThunk,
  spinThunk,
  type ThunkDef,
} from 'exoproc-thunks';
import { globalAddressAccess } from 'exoproc-utils';
import {
  registerStub,
  type Stub,
  type StubDescriptor,
  type StubScanRegion,
} from 'bun-xffi';

/** Supported 64-bit general purpose registers for x64 redirection. */
export type GeneralPurposeRegs = Extract<
  keyof Native.ThreadContext,
  | 'Rax'
  | 'Rcx'
  | 'Rdx'
  | 'Rbx'
  | 'Rsp'
  | 'Rbp'
  | 'Rsi'
  | 'Rdi'
  | 'R8'
  | 'R9'
  | 'R10'
  | 'R11'
  | 'R12'
  | 'R13'
  | 'R14'
  | 'R15'
>;

/** Register priority sequence (callee-saved first). */
export const leastClobberedRegs: GeneralPurposeRegs[] = [
  'Rbx',
  'Rbp',
  'Rdi',
  'Rsi',
];

const PIVOT_REGS: Exclude<GeneralPurposeRegs, 'Rsp'>[] = [
  'Rax',
  'Rcx',
  'Rdx',
  'Rbx',
  'Rbp',
  'Rsi',
  'Rdi',
  'R8',
  'R9',
  'R10',
  'R11',
  'R12',
  'R13',
  'R14',
  'R15',
];

/** A collection of addresses and register keys used for thread redirection. */
export interface ThreadStubs {
  spinStub: Stub;
  pushRetStub: Stub;
  jumpStub: Stub;
  retStub: Stub;
  addRsp28RetStub: Stub;
  pushRetRegKey: GeneralPurposeRegs;
  jumpRegKey: GeneralPurposeRegs;
}

interface SystemModuleRange {
  readonly name: string;
  readonly base: bigint;
  readonly end: bigint;
}

let _regions: StubScanRegion[] | undefined;
let _systemModules: SystemModuleRange[] | undefined;
let _stubsRegistered = false;

function getSystemModules(): SystemModuleRange[] {
  if (_systemModules) return _systemModules;
  try {
    const entries: Array<[string, Native.Module]> = [
      ['ntdll.dll', Native.Module.ntdll],
      ['kernel32.dll', Native.Module.kernel32],
      ['kernelbase.dll', Native.Module.kernelbase],
    ];
    _systemModules = entries.map(([name, mod]) => {
      const base = BigInt(mod.base.address);
      return { name, base, end: base + BigInt(mod.size) };
    });
    _regions = entries.map(([, mod]) => ({
      base: mod.base.address as bigint | number,
      size: mod.size,
    }));
    return _systemModules;
  } catch {
    return [];
  }
}

function resolveSystemModule(address: bigint): string | undefined {
  for (const mod of getSystemModules()) {
    if (address >= mod.base && address < mod.end) return mod.name;
  }
  return undefined;
}

function registerStubAddress(key: string, stub: Stub, pid?: number): void {
  const addr = BigInt(stub.address);
  const modName = resolveSystemModule(addr);
  if (modName) {
    registerModulePrebound(key, addr, modName);
  } else if (pid !== undefined) {
    globalAddressAccess.grant(key, addr, pid);
  }
}

/** Marks core system DLLs as loaded in `pid` for module-scoped thunk reuse. */
export function registerSystemModulesForProcess(pid: number): void {
  for (const mod of getSystemModules()) {
    globalAddressAccess.addProcessModule(pid, mod.name);
  }
}

/** Registers a concrete `ThreadStubs` set under canonical `exoproc-thunks` keys. */
export function registerThreadStubs(pid: number, stubs: ThreadStubs): void {
  registerSystemModulesForProcess(pid);
  registerStubAddress('transfer:spin', stubs.spinStub, pid);
  registerStubAddress('ret:plain', stubs.retStub, pid);
  registerStubAddress('ret:add_rsp:0x28', stubs.addRsp28RetStub, pid);
  registerStubAddress(
    `pivot:push_ret:${stubs.pushRetRegKey.toLowerCase()}`,
    stubs.pushRetStub,
    pid,
  );
  registerStubAddress(
    `pivot:jmp_reg:${stubs.jumpRegKey.toLowerCase()}`,
    stubs.jumpStub,
    pid,
  );
}

const LIMIT = 50;
const _descriptors = new Map<string, StubDescriptor>();

function toSignature(bytes: Uint8Array): string {
  return Array.from(bytes, (b) =>
    b.toString(16).toUpperCase().padStart(2, '0'),
  ).join(' ');
}

function registerThunkDescriptor(thunk: ThunkDef): void {
  if (!_regions) getSystemModules();
  _descriptors.set(
    thunk.key,
    registerStub(toSignature(thunk.bytes!), {
      limit: LIMIT,
      regions: _regions ?? [],
    }),
  );
}

registerThunkDescriptor(spinThunk());
registerThunkDescriptor(retThunk());
registerThunkDescriptor(addRspRetThunk(0x28));
for (const reg of PIVOT_REGS) {
  const x64Reg = reg.toLowerCase() as Parameters<typeof pivotPushRetThunk>[0];
  registerThunkDescriptor(pivotPushRetThunk(x64Reg));
  registerThunkDescriptor(pivotJmpRegThunk(x64Reg));
}

function safeGet(key: string): Stub | undefined {
  try {
    return _descriptors.get(key)?.getStub();
  } catch {
    return undefined;
  }
}

function pickPivotStub(
  prefix: 'pivot:push_ret' | 'pivot:jmp_reg',
  regKey?: GeneralPurposeRegs,
): { stub: Stub; regKey: GeneralPurposeRegs } | undefined {
  for (const reg of regKey ? [regKey] : leastClobberedRegs) {
    const stub = safeGet(`${prefix}:${reg.toLowerCase()}`);
    if (stub) return { stub, regKey: reg };
  }
  return undefined;
}

/** Resolves once all stub scans complete and records them in `globalAddressAccess`. */
export function whenStubsReady(): Promise<void> {
  return Promise.all(
    Array.from(_descriptors.values(), (d) => d.whenReady()),
  ).then(() => {
    if (_stubsRegistered) return;
    _stubsRegistered = true;
    for (const [key] of _descriptors) {
      const stub = safeGet(key);
      if (stub) registerStubAddress(key, stub);
    }
  });
}

export const getRandomSpinStub = (): Stub | undefined =>
  safeGet('transfer:spin');
export const getRandomRetStub = (): Stub | undefined => safeGet('ret:plain');
export const getRandomAddRsp28RetStub = (): Stub | undefined =>
  safeGet('ret:add_rsp:0x28');
export const getRandomPushretStub = (regKey?: GeneralPurposeRegs) =>
  pickPivotStub('pivot:push_ret', regKey);
export const getRandomJumpStub = (regKey?: GeneralPurposeRegs) =>
  pickPivotStub('pivot:jmp_reg', regKey);
