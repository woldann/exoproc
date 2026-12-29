import {
  isMiddlewareAccessor,
  type ICallableMemoryAccessor,
  type IMemoryAccessor,
} from 'bun-xffi';
import {
  BootstrapHostAccessor,
  HostAccessor,
  IndirectCallRedirectorAccessor,
  MachineCodePoolMiddleware,
  MarshallingCallableAccessor,
  ScannerMiddleware,
  ThrowingMemoryAccessor,
} from './middleware/index.js';
import {
  PipeCallAccessor,
  type PipeCallAccessorOptions,
} from './pipe-call-accessor.js';

/**
 * Full, `nthread`-free {@link HostAccessor} backed directly by a
 * {@link PipeCallAccessor} (single owner of the NamedPipe server and framing).
 */
export class IndirectPipeCallHostAccessor extends HostAccessor {
  public readonly pipeCall: PipeCallAccessor;
  private readonly bootstrapRoot: BootstrapHostAccessor;

  constructor(
    pidOrBackend: number | IMemoryAccessor,
    options: PipeCallAccessorOptions = {},
  ) {
    const pid =
      typeof pidOrBackend === 'number' ? pidOrBackend : pidOrBackend.processId;
    super(new ThrowingMemoryAccessor(pid));

    const bootstrap = new BootstrapHostAccessor(pid, this);
    this.bootstrapRoot = bootstrap;
    const pipeCall = new PipeCallAccessor(pidOrBackend, options, bootstrap);
    bootstrap.backend = pipeCall as unknown as ICallableMemoryAccessor;

    const redirector = new IndirectCallRedirectorAccessor(
      pipeCall as unknown as ICallableMemoryAccessor,
      bootstrap,
    );
    const machineCodePool = new MachineCodePoolMiddleware(
      redirector,
      bootstrap,
    );
    const scanner = new ScannerMiddleware(machineCodePool, bootstrap);
    const marshalling = new MarshallingCallableAccessor(scanner, bootstrap);

    this.backend = marshalling;
    let b: ICallableMemoryAccessor = marshalling;
    while (isMiddlewareAccessor(b)) {
      b = b.backend;
    }
    if (b) {
      this._processId = b.processId;
    }

    this.pipeCall = pipeCall;
  }

  protected override async onInit(): Promise<void> {
    await this.bootstrapRoot.init();
  }

  override async deinit(): Promise<void> {
    try {
      await super.deinit();
    } finally {
      try {
        await this.bootstrapRoot.deinit();
      } catch {
        // ignore teardown errors if target thread already exited
      }
      try {
        await this.pipeCall.deinit();
      } catch {
        // ignore teardown errors if target thread already exited
      }
      this.pipeCall.close();
    }
  }
}
