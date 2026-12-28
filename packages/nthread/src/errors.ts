import { ExoprocError } from 'exoproc-utils';

export class NoSleepAddressError extends ExoprocError {
  constructor() {
    super('No valid sleep address could be found or auto-discovered');
  }
}

export class NoPushretAddressError extends ExoprocError {
  constructor() {
    super('No valid pushret stub could be found or auto-discovered');
  }
}

export class NoJumpAddressError extends ExoprocError {
  constructor() {
    super('No valid jump stub could be found or auto-discovered');
  }
}

export class NoRetAddressError extends ExoprocError {
  constructor() {
    super('No valid ret stub could be found or auto-discovered');
  }
}

export class NoAddRsp28RetAddressError extends ExoprocError {
  constructor() {
    super('No valid add rsp, 0x28; ret stub could be found or auto-discovered');
  }
}

export class WaitAbortedError extends ExoprocError {
  constructor() {
    super('Thread wait was aborted');
  }
}

export class CallTimeoutError extends ExoprocError {
  public readonly target: bigint;
  public readonly waitResult: number;

  constructor(target: bigint, waitResult: number) {
    super(
      `Thread did not return to sleep address (wait result: ${waitResult})`,
    );
    this.target = target;
    this.waitResult = waitResult;
  }
}

export class CallThreadDiedError extends ExoprocError {
  public readonly target: bigint;

  constructor(target: bigint) {
    super('Thread died during call (e.g. ExitThread / noreturn function)');
    this.target = target;
  }
}
