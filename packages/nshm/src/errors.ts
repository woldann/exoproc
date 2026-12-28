import { ExoprocError } from 'exoproc-utils';

export class CreateFileMappingFailedError extends ExoprocError {
  constructor(public readonly lastError: number) {
    super(
      `CreateFileMappingA failed in target process (GetLastError=${lastError})`,
    );
  }
}

export class OpenDummyProcessFailedError extends ExoprocError {
  constructor(
    public readonly pid: number,
    public readonly lastError: number,
    public readonly inTarget: boolean,
  ) {
    super(
      `OpenProcess(${pid}) failed ${inTarget ? 'in target process' : 'in local process'} (GetLastError=${lastError})`,
    );
  }
}

export class DuplicateHandleFailedError extends ExoprocError {
  constructor(
    public readonly lastError: number,
    public readonly inTarget: boolean,
  ) {
    super(
      `DuplicateHandle failed ${inTarget ? 'in target process' : 'in local process'} (GetLastError=${lastError})`,
    );
  }
}

export class MapViewOfFileFailedError extends ExoprocError {
  constructor(
    public readonly lastError: number,
    public readonly inTarget: boolean,
  ) {
    super(
      `MapViewOfFile failed ${inTarget ? 'in target process' : 'in local process'} (GetLastError=${lastError})`,
    );
  }
}
