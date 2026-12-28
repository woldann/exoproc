import { ExoprocError } from 'exoproc-utils';

export class TrampolineSpaceError extends ExoprocError {
  constructor(target: bigint, decodedBytes: number) {
    super(
      `Not enough room to hook 0x${target.toString(16)}: only decoded ${decodedBytes} bytes, need at least 5`,
    );
  }
}

export class TrampolineRelocationError extends ExoprocError {
  constructor(reason: string) {
    super(`Cannot relocate target's prologue into a trampoline: ${reason}`);
  }
}

export class HookNotEnabledError extends ExoprocError {
  constructor(target: bigint) {
    super(`Hook at 0x${target.toString(16)} is not enabled`);
  }
}
