import { describe, expect, test } from 'bun:test';
import {
  FRAME_HEADER_SIZE,
  FrameDecoder,
  FrameType,
  encodeFrame,
  parseEndpoint,
  resolvePipeEndpoint,
  toWindowsPipePath,
} from 'exoproc-utils';

describe('exoproc-utils transport-agnostic frame protocol', () => {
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

  test('parses tcp, pipe, unix, and platform-default endpoints uniformly', () => {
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

    expect(parseEndpoint('unix:///tmp/demo.sock')).toEqual({
      transport: 'unix',
      name: 'demo',
      path: '/tmp/demo.sock',
    });

    expect(resolvePipeEndpoint('bare_id', 'win32')).toEqual({
      name: 'bare_id',
      pipePath: '\\\\.\\pipe\\bare_id',
    });

    expect(toWindowsPipePath('pipe://abc.sock')).toBe('\\\\.\\pipe\\abc');
    expect(() => resolvePipeEndpoint('tcp://127.0.0.1:9123')).toThrow(
      /Expected a pipe or Unix socket endpoint/,
    );
  });
});
