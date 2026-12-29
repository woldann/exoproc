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
  type PipeCallTransport,
} from './pipe-call-accessor.js';

/**
 * Full, `nthread`-free {@link HostAccessor} whose base call mechanism is a
 * {@link PipeCallAccessor} with `launchMode: 'none'` (attaching to a target
 * thread already waiting inside a NamedPipe command loop, e.g. during a `jshook` hit).
 *
 * Builds the same indirect middleware pipeline as
 * {@link IndirectNThreadHostAccessor} — minus `nthread` and temp-file transfer
 * layers (RPM/WPM backend handles memory directly without hijack):
 * `IndirectCallRedirectorAccessor` → `MachineCodePoolMiddleware` →
 * `MemsetWriteAccessor` → `MemcmpReadAccessor` → `ScannerMiddleware` →
 * `MarshallingCallableAccessor`.
 *
 * All layers initialize lazily on first use, so pure pass-through JS hooks pay
 * zero `onInit()` overhead.
 */
export class IndirectPipeCallHostAccessor extends HostAccessor {
  public readonly pipeCall: PipeCallAccessor;
  private readonly bootstrapRoot: BootstrapHostAccessor;

  constructor(
    pidOrBackend: number | IMemoryAccessor,
    transport: PipeCallTransport,
  ) {
    const pid =
      typeof pidOrBackend === 'number' ? pidOrBackend : pidOrBackend.processId;
    super(new ThrowingMemoryAccessor(pid));

    const bootstrap = new BootstrapHostAccessor(pid, this);
    this.bootstrapRoot = bootstrap;
    const pipeCall = new PipeCallAccessor(
      pidOrBackend,
      { launchMode: 'none', transport },
      bootstrap,
    );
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
      this.pipeCall.close();
    }
  }
}
