import { describe, expect, test } from 'bun:test';
import {
  FRAME_HEADER_SIZE,
  FRAME_TYPE_PLUGIN_MIN,
  FrameChannel,
  FrameDecoder,
  FrameType,
  encodeFrame,
  parseEndpoint,
  resolvePipeEndpoint,
  toWindowsPipePath,
  type ByteTransport,
} from 'exoproc-utils';

function createMemoryTransportPair(): [ByteTransport, ByteTransport] {
  const makeSide = () => {
    const dataListeners = new Set<(chunk: Uint8Array) => void>();
    const closeListeners = new Set<(err?: Error) => void>();
    let closed = false;
    return {
      dataListeners,
      closeListeners,
      deliver(chunk: Uint8Array) {
        if (closed) return;
        for (const cb of dataListeners) cb(chunk);
      },
      end() {
        if (closed) return;
        closed = true;
        for (const cb of closeListeners) cb();
      },
      setClosed() {
        closed = true;
      },
    };
  };

  const sA = makeSide();
  const sB = makeSide();
  const tA: ByteTransport = {
    send: (d) => sB.deliver(d),
    onData: (cb) => {
      sA.dataListeners.add(cb);
      return () => sA.dataListeners.delete(cb);
    },
    onClose: (cb) => {
      sA.closeListeners.add(cb);
      return () => sA.closeListeners.delete(cb);
    },
    close: () => {
      sA.setClosed();
      sB.end();
    },
  };
  const tB: ByteTransport = {
    send: (d) => sA.deliver(d),
    onData: (cb) => {
      sB.dataListeners.add(cb);
      return () => sB.dataListeners.delete(cb);
    },
    onClose: (cb) => {
      sB.closeListeners.add(cb);
      return () => sB.closeListeners.delete(cb);
    },
    close: () => {
      sB.setClosed();
      sA.end();
    },
  };
  return [tA, tB];
}

describe('exoproc-utils 9-byte frame protocol', () => {
  test('encodes and decodes coalesced and byte-fragmented frames', () => {
    const f1 = encodeFrame(FrameType.RAW_REQ, 1, new Uint8Array([1, 2, 3, 4]));
    const f2 = encodeFrame(FrameType.RPC_RES, 42, { ok: true, msg: 'hi' });
    const f3 = encodeFrame(FrameType.PING, 99);
    const stream = Buffer.concat([f1, f2, f3]);

    expect(f3.length).toBe(FRAME_HEADER_SIZE);

    const decoder = new FrameDecoder();
    const out = [];
    for (let i = 0; i < stream.length; i += 2) {
      out.push(...decoder.push(stream.subarray(i, i + 2)));
    }

    expect(out.length).toBe(3);
    expect(out[0]?.type).toBe(FrameType.RAW_REQ);
    expect(out[0]?.reqId).toBe(1);
    expect(Array.from(out[0]!.payload)).toEqual([1, 2, 3, 4]);

    expect(out[1]?.type).toBe(FrameType.RPC_RES);
    expect(out[1]?.reqId).toBe(42);
    expect(JSON.parse(out[1]!.payload.toString('utf8'))).toEqual({
      ok: true,
      msg: 'hi',
    });

    expect(out[2]?.type).toBe(FrameType.PING);
    expect(out[2]?.reqId).toBe(99);
    expect(out[2]?.payload.length).toBe(0);
  });

  test('rejects frames exceeding maxFrameSize and resets decoder buffer', () => {
    const decoder = new FrameDecoder({ maxFrameSize: 16 });
    const oversized = encodeFrame(FrameType.RAW_REQ, 1, Buffer.alloc(32));
    expect(() => decoder.push(oversized)).toThrow(/exceeds maxFrameSize/);

    const valid = encodeFrame(FrameType.PONG, 7, 'ok');
    const frames = decoder.push(valid);
    expect(frames.length).toBe(1);
    expect(frames[0]?.payload.toString('utf8')).toBe('ok');
  });

  test('multiplexes plugin frames (0x80+) and rejects ERROR frames over FrameChannel', async () => {
    const [tClient, tServer] = createMemoryTransportPair();
    const client = new FrameChannel(tClient);
    const server = new FrameChannel(tServer);

    const JAVA_GET_FIELD = FRAME_TYPE_PLUGIN_MIN;
    const JAVA_VALUE = FRAME_TYPE_PLUGIN_MIN + 1;

    server.onFrame((frame) => {
      if (frame.type === JAVA_GET_FIELD) {
        const handle = frame.payload.readUInt32LE(0);
        const fieldId = frame.payload.readUInt32LE(4);
        if (handle === 0) {
          server.send(FrameType.ERROR, 'null handle', frame.reqId);
          return;
        }
        const out = Buffer.allocUnsafe(4);
        out.writeInt32LE(handle + fieldId, 0);
        server.send(JAVA_VALUE, out, frame.reqId);
      }
    });

    const args = Buffer.allocUnsafe(8);
    args.writeUInt32LE(100, 0);
    args.writeUInt32LE(23, 4);
    const badArgs = Buffer.alloc(8);

    const [res, errOutcome] = await Promise.all([
      client.request(JAVA_GET_FIELD, args),
      client.request(JAVA_GET_FIELD, badArgs).catch((e: Error) => e.message),
    ]);

    expect(res.type).toBe(JAVA_VALUE);
    expect(res.payload.readInt32LE(0)).toBe(123);
    expect(errOutcome).toBe('null handle');

    client.close();
  });

  test('parses tcp, pipe, and default Named Pipe endpoints', () => {
    expect(parseEndpoint('tcp://127.0.0.1:9123')).toEqual({
      transport: 'tcp',
      host: '127.0.0.1',
      port: 9123,
      address: '127.0.0.1:9123',
    });

    expect(parseEndpoint('pipe://my_session')).toEqual({
      transport: 'pipe',
      name: 'my_session',
      path: '\\\\.\\pipe\\my_session',
    });

    expect(parseEndpoint('\\\\.\\pipe\\win_demo')).toEqual({
      transport: 'pipe',
      name: 'win_demo',
      path: '\\\\.\\pipe\\win_demo',
    });

    expect(resolvePipeEndpoint('bare_id')).toEqual({
      name: 'bare_id',
      pipePath: '\\\\.\\pipe\\bare_id',
    });

    expect(toWindowsPipePath('pipe://abc')).toBe('\\\\.\\pipe\\abc');
    expect(() => resolvePipeEndpoint('tcp://127.0.0.1:9123')).toThrow(
      /Expected a Named Pipe endpoint/,
    );
  });
});
