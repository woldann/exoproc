import { ExoprocError } from 'exoproc-utils';
import type { NativePointer } from 'bun-xffi';

export class InvalidHandleError extends ExoprocError {
  constructor() {
    super('Invalid handle');
  }
}

export class ThreadClosedError extends ExoprocError {
  constructor() {
    super('Thread handle is closed');
  }
}

export class ThreadOpenError extends ExoprocError {
  public readonly tid: number;

  constructor(tid: number) {
    super(`Failed to open thread ${tid}`);
    this.tid = tid;
  }
}

export class CreateLocalThreadError extends ExoprocError {
  public readonly address: NativePointer;

  constructor(address: NativePointer) {
    super(`CreateThread failed at ${address.toString()}`);
    this.address = address;
  }
}

export class SuspendThreadError extends ExoprocError {
  constructor() {
    super('SuspendThread failed');
  }
}

export class ResumeThreadError extends ExoprocError {
  constructor() {
    super('ResumeThread failed');
  }
}

export class GetContextError extends ExoprocError {
  constructor() {
    super('GetThreadContext failed');
  }
}

export class SetContextError extends ExoprocError {
  constructor() {
    super('SetThreadContext failed');
  }
}

export class GetExitCodeError extends ExoprocError {
  constructor() {
    super('GetExitCodeThread failed');
  }
}

export class TerminateThreadError extends ExoprocError {
  constructor() {
    super('TerminateThread failed');
  }
}

export class ModuleClosedError extends ExoprocError {
  constructor() {
    super('Module handle is closed');
  }
}

export class ModuleNotFoundError extends ExoprocError {
  public readonly moduleName: string;

  constructor(moduleName: string) {
    super(`Failed to get module handle for ${moduleName}`);
    this.moduleName = moduleName;
  }
}

export class ModuleInfoError extends ExoprocError {
  public readonly moduleName: string;

  constructor(moduleName: string) {
    super(`Failed to get module information for ${moduleName}`);
    this.moduleName = moduleName;
  }
}

export class ProcAddressError extends ExoprocError {
  public readonly procName: string;

  constructor(procName: string) {
    super(`Failed to get proc address for ${procName}`);
    this.procName = procName;
  }
}

export class ProcessClosedError extends ExoprocError {
  constructor() {
    super('Process handle is closed');
  }
}

export class ProcessOpenError extends ExoprocError {
  constructor(public readonly pid: number) {
    super(`Failed to open process ${pid}`);
  }
}

export class CreateThreadError extends ExoprocError {
  constructor(public readonly address: NativePointer) {
    super(`CreateRemoteThread failed at ${address.toString()}`);
  }
}

export class InvalidSnapshotFlagError extends ExoprocError {
  public readonly requiredFlag: string;

  constructor(requiredFlag: string) {
    super(`Snapshot was not created with ${requiredFlag} flag`);
    this.requiredFlag = requiredFlag;
  }
}
