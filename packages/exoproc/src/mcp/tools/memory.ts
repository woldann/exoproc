import { MemoryProtection } from 'bun-xffi';
import { resolveAccessor } from './session.js';

export async function readMemory(options: {
  session?: string | number;
  address: string | number | bigint;
  size: number;
}): Promise<{
  address: string;
  size: number;
  hex: string;
  ascii: string;
  uint32?: number;
  uint64?: string;
}> {
  const addr = BigInt(options.address);
  const acc = await resolveAccessor(options.session);
  const buf = await acc.read(addr, options.size);

  let u32: number | undefined;
  let u64: string | undefined;

  if (buf.length >= 4) {
    u32 = buf.readUInt32LE(0);
  }
  if (buf.length >= 8) {
    u64 = `0x${buf.readBigUInt64LE(0).toString(16)}`;
  }

  const ascii = Array.from(buf)
    .map((b: number) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.'))
    .join('');

  return {
    address: `0x${addr.toString(16)}`,
    size: buf.length,
    hex: buf.toString('hex'),
    ascii,
    uint32: u32,
    uint64: u64,
  };
}

export async function writeMemory(options: {
  session?: string | number;
  address: string | number | bigint;
  hex: string;
}): Promise<{ success: boolean; address: string; bytesWritten: number }> {
  const addr = BigInt(options.address);
  const cleanHex = options.hex.replace(/[^0-9a-fA-F]/g, '');
  const buf = Buffer.from(cleanHex, 'hex');
  const acc = await resolveAccessor(options.session);
  await acc.write(addr, buf);

  return {
    success: true,
    address: `0x${addr.toString(16)}`,
    bytesWritten: buf.length,
  };
}

interface ParsedWildcardPattern {
  bytes: number[];
  mask: boolean[];
  anchorOffset: number;
  anchorHex: string;
  hasWildcards: boolean;
}

function parseWildcardPattern(signature: string): ParsedWildcardPattern {
  let cleanSig = signature.replace(/(0x|\\x)/gi, '');
  if (!cleanSig.includes(' ')) {
    cleanSig = cleanSig.replace(/(.{2})/g, '$1 ').trim();
  }
  const parts = cleanSig.split(/\s+/).filter(Boolean);
  const bytes: number[] = [];
  const mask: boolean[] = [];
  let hasWildcards = false;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === '?' || lower === '??' || lower === 'x' || lower === 'xx') {
      bytes.push(0);
      mask.push(false);
      hasWildcards = true;
    } else {
      const byte = parseInt(part, 16);
      if (Number.isNaN(byte) || byte < 0 || byte > 255) {
        throw new Error(
          `Invalid byte in signature: ${part} (from original: ${signature})`,
        );
      }
      bytes.push(byte);
      mask.push(true);
    }
  }

  // Pick the longest contiguous non-wildcard run to use with native memmem scanning.
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) {
      if (curLen === 0) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curLen = 0;
    }
  }

  if (bestLen === 0) {
    throw new Error(
      `Pattern must contain at least one non-wildcard byte: ${signature}`,
    );
  }

  const anchorHex = bytes
    .slice(bestStart, bestStart + bestLen)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');

  return { bytes, mask, anchorOffset: bestStart, anchorHex, hasWildcards };
}

export async function scanPattern(options: {
  session?: string | number;
  pattern: string;
  address?: string | number | bigint;
  size?: number;
  maxMatches?: number;
}): Promise<{
  pattern: string;
  baseAddress: string;
  size: number;
  matches: string[];
}> {
  const acc = await resolveAccessor(options.session);
  const base =
    options.address !== undefined ? BigInt(options.address) : 0x10000n;
  const size = options.size ?? 0x1000000;
  const maxMatches = Math.min(500, Math.max(1, options.maxMatches ?? 100));
  const matches: string[] = [];

  const parsed = parseWildcardPattern(options.pattern);
  if (!parsed.hasWildcards) {
    for await (const m of acc.scan(base, size, options.pattern)) {
      matches.push(`0x${BigInt(m.address).toString(16)}`);
      if (matches.length >= maxMatches) break;
    }
  } else {
    const end = base + BigInt(size);
    const offset = BigInt(parsed.anchorOffset);
    const patLen = parsed.bytes.length;
    for await (const m of acc.scan(base, size, parsed.anchorHex)) {
      const candidate = BigInt(m.address) - offset;
      if (candidate < base || candidate + BigInt(patLen) > end) continue;
      try {
        const window = await acc.read(candidate, patLen);
        if (window.length < patLen) continue;
        let ok = true;
        for (let i = 0; i < patLen; i++) {
          if (parsed.mask[i] && window[i] !== parsed.bytes[i]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          matches.push(`0x${candidate.toString(16)}`);
          if (matches.length >= maxMatches) break;
        }
      } catch {
        // Candidate straddled an unreadable page boundary
      }
    }
  }

  return {
    pattern: options.pattern,
    baseAddress: `0x${base.toString(16)}`,
    size,
    matches,
  };
}

export async function allocateMemory(options: {
  session?: string | number;
  size: number;
  protect?: number;
}): Promise<{ address: string; size: number }> {
  const acc = await resolveAccessor(options.session);
  const prot = options.protect ?? MemoryProtection.EXECUTE_READWRITE;
  const addr = await acc.alloc(options.size, null, prot);

  return {
    address: `0x${BigInt(addr!.toString()).toString(16)}`,
    size: options.size,
  };
}
