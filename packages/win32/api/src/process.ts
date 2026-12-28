import {
  NativePointer,
  RemoteMemoryAccessor,
  localMemoryAccessor,
  resolveAddress,
  type IMemoryAccessor,
} from 'bun-xffi';
import { Thread } from './thread.js';
import {
  Kernel32Impl,
  ProcessAccess,
  PROCESS_MEMORY_COUNTERS_EX_SIZE,
  ProcessMemoryCountersEx,
  PsapiImpl,
  ThreadCreationFlags,
  type SecurityAttributes,
  ToolhelpSnapshotFlag,
} from 'bun-xffi';
type HANDLE = bigint;
type SIZE_T = bigint;

import { Handle } from './handle.js';

import { ToolhelpSnapshot } from './snapshot.js';

export class Process extends Handle {
  public readonly pid: number;
  public readonly memory: IMemoryAccessor;

  constructor(handle: HANDLE, pid?: number, checkValid: boolean = true) {
    super(handle, checkValid);
    this.pid = pid ?? Kernel32Impl.GetProcessId(handle);
    this.memory = new RemoteMemoryAccessor(this.pid, {
      handle: this.rawHandle as any,
    });
  }

  static open(pid: number, access: number = ProcessAccess.ALL_ACCESS): Process {
    const handle = Kernel32Impl.OpenProcess(access, 0, pid);
    if (!handle) {
      throw new Error(`Failed to open process ${pid}`);
    }
    return new Process(handle, pid);
  }

  override toString(): string {
    if (!this.isValid()) return `Process(${this.pid})[Closed]`;
    return `Process(${this.pid})[${super.toString()}]`;
  }

  createThread(
    startAddress: NativePointer,
    parameter: NativePointer | null = null,
    stackSize: SIZE_T = 0n as SIZE_T,
    flags: ThreadCreationFlags | number = ThreadCreationFlags.IMMEDIATE,
    attributes: SecurityAttributes | null = null,
  ): Thread {
    if (!this.isValid()) throw new Error('Process handle is closed');
    const handle = Kernel32Impl.CreateRemoteThread(
      this.rawHandle,
      attributes,
      stackSize,
      resolveAddress(startAddress),
      parameter ? resolveAddress(parameter) : null,
      flags,
      null,
    );
    if (!handle) {
      throw new Error(
        `CreateRemoteThread failed at ${startAddress.toString()}`,
      );
    }
    return new Thread(handle);
  }

  getThreadIds(): number[] {
    const snapshot = new ToolhelpSnapshot(
      ToolhelpSnapshotFlag.SNAPTHREAD,
      this.pid,
    );
    const ids: number[] = [];
    for (const thread of snapshot.getThreads()) {
      ids.push(thread.tid);
    }
    snapshot.close();
    return ids;
  }

  is64Bit(): boolean {
    if (!this.isValid()) throw new Error('Process handle is closed');
    const wow64Buf = Buffer.alloc(4);
    const success = Kernel32Impl.IsWow64Process(this.rawHandle, wow64Buf);
    if (!success) {
      return true;
    }
    return wow64Buf.readUInt32LE(0) === 0;
  }

  getMemoryInfo(): {
    pageFaultCount: number;
    peakWorkingSetSize: bigint;
    workingSetSize: bigint;
    pagefileUsage: bigint;
    peakPagefileUsage: bigint;
    privateUsage: bigint;
  } {
    if (!this.isValid()) throw new Error('Process handle is closed');
    const counters = new ProcessMemoryCountersEx();
    counters.cb = PROCESS_MEMORY_COUNTERS_EX_SIZE;
    // Open a real handle when called on the GetCurrentProcess() pseudo-handle (-1)
    // since psapi!GetProcessMemoryInfo can reject pseudo-handles.
    const isPseudoCurrent = this.rawHandle === 0xffffffffffffffffn;
    const targetHandle = isPseudoCurrent
      ? Kernel32Impl.OpenProcess(
          ProcessAccess.QUERY_INFORMATION | ProcessAccess.VM_READ,
          0,
          this.pid,
        )
      : this.rawHandle;
    if (!targetHandle) {
      throw new Error(`Failed to open process ${this.pid}`);
    }
    try {
      const ok = PsapiImpl.GetProcessMemoryInfo(
        targetHandle,
        counters,
        counters.size,
      );
      if (!ok) {
        throw new Error(
          `GetProcessMemoryInfo failed for PID ${this.pid} (err=${Kernel32Impl.GetLastError()})`,
        );
      }
      return {
        pageFaultCount: Number(counters.PageFaultCount),
        peakWorkingSetSize: BigInt(counters.PeakWorkingSetSize),
        workingSetSize: BigInt(counters.WorkingSetSize),
        pagefileUsage: BigInt(counters.PagefileUsage),
        peakPagefileUsage: BigInt(counters.PeakPagefileUsage),
        privateUsage: BigInt(counters.PrivateUsage),
      };
    } finally {
      if (isPseudoCurrent) {
        Kernel32Impl.CloseHandle(targetHandle);
      }
    }
  }

  static current(): CurrentProcess {
    return currentProcess;
  }
}

export class CurrentProcess extends Process {
  public override readonly memory: IMemoryAccessor = localMemoryAccessor;

  constructor() {
    super(
      Kernel32Impl.GetCurrentProcess(),
      Kernel32Impl.GetCurrentProcessId(),
      false,
    );
  }

  override createThread(
    startAddress: NativePointer,
    parameter?: NativePointer | null,
    stackSize: SIZE_T = 0n as SIZE_T,
    flags?: ThreadCreationFlags | number,
    attributes?: SecurityAttributes | null,
  ): Thread {
    return Thread.create(
      startAddress,
      parameter ?? null,
      stackSize,
      flags,
      attributes,
    );
  }

  override isValid(): boolean {
    return true;
  }

  override close() {}
}

let _currentProcess: CurrentProcess | undefined;
export function getCurrentProcess(): CurrentProcess {
  if (!_currentProcess) {
    _currentProcess = new CurrentProcess();
  }
  return _currentProcess;
}
export const currentProcess: CurrentProcess = new Proxy({} as CurrentProcess, {
  get(_target, prop, receiver) {
    return Reflect.get(getCurrentProcess(), prop, receiver);
  },
  set(_target, prop, value, receiver) {
    return Reflect.set(getCurrentProcess(), prop, value, receiver);
  },
});
