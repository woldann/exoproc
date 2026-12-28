import { resolveAddress } from './ffi.js';
import { functionRegistry } from './cfunction.js';
const debugLog = {
  debug: (msg: string) => console.debug(`[DebugAccessor] ${msg}`),
};

export function formatAddr(address: any): string {
  try {
    const addrVal = resolveAddress(address);
    return `0x${BigInt(addrVal).toString(16)}`;
  } catch {
    return String(address);
  }
}

export function getFunctionName(func: any): string {
  try {
    const addrVal = BigInt(resolveAddress(func.ptr ?? func));
    const reg = functionRegistry.get(addrVal);
    if (reg) {
      return reg.library ? `${reg.library}!${reg.name}` : reg.name;
    }
    if (func.name) return func.name;
  } catch {
    /* ignore resolution errors */
  }
  return formatAddr(func.ptr ?? func);
}

export function formatResultDetail(result: any): string {
  if (result === null || result === undefined) return String(result);

  if (typeof result === 'boolean') {
    return String(result);
  }

  if (typeof result === 'string') {
    return `"${result}"`;
  }

  if (Buffer.isBuffer(result)) {
    const maxLen = 32;
    const slice = result.slice(0, maxLen);
    const hexBytes: string[] = [];
    let asciiChars = '';
    for (const byte of slice) {
      hexBytes.push(byte.toString(16).padStart(2, '0'));
      if (byte >= 32 && byte <= 126) {
        asciiChars += String.fromCharCode(byte);
      } else {
        asciiChars += '.';
      }
    }
    const hexStr = hexBytes.join(' ');
    const truncated = result.length > maxLen ? '...' : '';
    return `Buffer(len=${result.length}, hex=[${hexStr}${truncated}], ascii="${asciiChars}${truncated}")`;
  }

  if (ArrayBuffer.isView(result) && !(result instanceof DataView)) {
    const buf = Buffer.from(
      result.buffer,
      result.byteOffset,
      result.byteLength,
    );
    const typeName = result.constructor.name;
    const maxLen = 32;
    const slice = buf.slice(0, maxLen);
    const hexBytes: string[] = [];
    let asciiChars = '';
    for (const byte of slice) {
      hexBytes.push(byte.toString(16).padStart(2, '0'));
      if (byte >= 32 && byte <= 126) {
        asciiChars += String.fromCharCode(byte);
      } else {
        asciiChars += '.';
      }
    }
    const hexStr = hexBytes.join(' ');
    const truncated = buf.length > maxLen ? '...' : '';
    return `${typeName}(len=${buf.length}, hex=[${hexStr}${truncated}], ascii="${asciiChars}${truncated}")`;
  }

  if (typeof result === 'number' || typeof result === 'bigint') {
    if (typeof result === 'number' && !Number.isInteger(result)) {
      return `${result}`;
    }
    const valBig = BigInt(result);
    const unsigned64 = BigInt.asUintN(64, valBig);
    const signed64 = BigInt.asIntN(64, valBig);
    const hexStr = `0x${unsigned64.toString(16)}`;
    if (signed64 < 0n) {
      return `${hexStr} (dec: ${unsigned64.toString()}, signed: ${signed64.toString()})`;
    } else {
      return `${hexStr} (dec: ${unsigned64.toString()})`;
    }
  }

  if (typeof result === 'object') {
    if (
      result.constructor &&
      result.constructor !== Object &&
      typeof result.toString === 'function' &&
      result.toString !== Object.prototype.toString
    ) {
      try {
        const strVal = result.toString();
        if (strVal !== '[object Object]') {
          if (/^0x[0-9a-fA-F]+$/.test(strVal)) {
            try {
              const resolved = resolveAddress(result);
              return `${strVal} (dec: ${resolved})`;
            } catch {
              return strVal;
            }
          }
          let addrPart = '';
          if (!strVal.includes('at 0x') && !strVal.includes('at ')) {
            try {
              const resolved = resolveAddress(result);
              if (resolved !== 0) {
                addrPart = ` [address: 0x${BigInt(resolved).toString(16)} (dec: ${resolved})]`;
              }
            } catch {
              /* ignore resolution errors */
            }
          }
          return `${strVal}${addrPart}`;
        }
      } catch {
        /* ignore toString/resolution errors */
      }
    }
    try {
      return JSON.stringify(result);
    } catch {
      return String(result);
    }
  }

  return String(result);
}

export async function debugRead(
  backendName: string,
  address: any,
  size: number,
  offset: number,
  fn: () => Promise<Buffer>,
): Promise<Buffer> {
  debugLog.debug(
    `read(address=${formatAddr(address)}, size=${size}, offset=${offset}) forwarding to ${backendName}`,
  );
  const res = await fn();
  debugLog.debug(`read returned ${formatResultDetail(res)}`);
  return res;
}

export async function debugWrite(
  backendName: string,
  address: any,
  data: any,
  offset: number,
  fn: () => Promise<number>,
): Promise<number> {
  debugLog.debug(
    `write(address=${formatAddr(address)}, data=${formatResultDetail(data)}, offset=${offset}) forwarding to ${backendName}`,
  );
  const res = await fn();
  debugLog.debug(`write returned ${res} bytes written`);
  return res;
}

export async function debugAlloc(
  backendName: string,
  size: number,
  address: any,
  protection: any,
  allocationType: any,
  fn: () => Promise<any>,
): Promise<any> {
  const protStr =
    protection !== undefined ? formatResultDetail(protection) : 'undefined';
  const allocTypeStr =
    allocationType !== undefined
      ? formatResultDetail(allocationType)
      : 'undefined';
  debugLog.debug(
    `alloc(size=0x${size.toString(16)} (dec: ${size}), address=${formatAddr(address)}, protection=${protStr}, allocationType=${allocTypeStr}) forwarding to ${backendName}`,
  );
  const res = await fn();
  debugLog.debug(`alloc returned address ${formatAddr(res)}`);
  return res;
}

export async function debugFree(
  backendName: string,
  address: any,
  size: number,
  freeType: any,
  fn: () => Promise<boolean>,
): Promise<boolean> {
  const freeTypeStr =
    freeType !== undefined ? formatResultDetail(freeType) : 'undefined';
  debugLog.debug(
    `free(address=${formatAddr(address)}, size=0x${size.toString(16)} (dec: ${size}), freeType=${freeTypeStr}) forwarding to ${backendName}`,
  );
  const res = await fn();
  debugLog.debug(`free returned ${res}`);
  return res;
}

export async function debugProtect(
  backendName: string,
  address: any,
  size: number,
  newProtect: any,
  fn: () => Promise<any>,
): Promise<any> {
  const protStr =
    newProtect !== undefined ? formatResultDetail(newProtect) : 'undefined';
  debugLog.debug(
    `protect(address=${formatAddr(address)}, size=0x${size.toString(16)} (dec: ${size}), newProtect=${protStr}) forwarding to ${backendName}`,
  );
  const res = await fn();
  debugLog.debug(`protect returned old protection: ${formatResultDetail(res)}`);
  return res;
}

export async function debugQuery(
  backendName: string,
  address: any,
  fn: () => Promise<any>,
): Promise<any> {
  debugLog.debug(
    `query(address=${formatAddr(address)}) forwarding to ${backendName}`,
  );
  const res = await fn();
  debugLog.debug(
    `query returned region base=${formatAddr(res.BaseAddress)}, size=0x${res.RegionSize.toString(16)} (state=${formatResultDetail(res.State)}, protect=${formatResultDetail(res.Protect)}, type=${formatResultDetail(res.Type)})`,
  );
  return res;
}

export async function debugCall(
  backendName: string,
  func: any,
  args: any[],
  fn: () => Promise<any>,
): Promise<any> {
  debugLog.debug(
    `call(func=${getFunctionName(func)}, args=[${args.map((a) => formatResultDetail(a)).join(', ')}]) forwarding to ${backendName}`,
  );
  const res = await fn();
  debugLog.debug(`call returned ${formatResultDetail(res)}`);
  return res;
}

export async function debugMachineCode(
  backendName: string,
  size: number,
  fn: () => Promise<number>,
): Promise<number> {
  debugLog.debug(`machineCode(size=${size}) forwarding to ${backendName}`);
  const res = await fn();
  debugLog.debug(`machineCode returned address ${formatAddr(res)}`);
  return res;
}

export async function* debugScan(
  backendName: string,
  address: any,
  size: number,
  pattern: any,
  fn: () => AsyncGenerator<any>,
): AsyncGenerator<any> {
  const patStr = typeof pattern === 'string' ? pattern : pattern.pattern;
  debugLog.debug(
    `scan(address=${formatAddr(address)}, size=${size}, pattern="${patStr}") forwarding to ${backendName}`,
  );
  let count = 0;
  for await (const hit of fn()) {
    count++;
    yield hit;
  }
  debugLog.debug(`scan completed yielding ${count} hit(s)`);
}
