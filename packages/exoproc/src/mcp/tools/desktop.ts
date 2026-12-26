import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Window } from 'bun-winapi';
import { Gdi32Impl, User32Impl } from 'bun-xffi';

export interface WindowItem {
  hwnd: string;
  editHwnd?: string;
  title: string;
  pid: number;
  tid: number;
  className?: string;
  rect?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
}

function encodeUtf16CString(str: string): Buffer {
  return Buffer.from(str + '\0', 'utf16le');
}

const SYSTEM_IME_CLASSES = new Set(['IME', 'Wine IME', 'MSCTFIME UI']);
const EDIT_CHILD_CLASSES = [
  'Edit',
  'RichEditD2DPT',
  'RichEdit20W',
  'Scintilla',
];

function findEditChildHwnd(parentHwnd: bigint): bigint {
  for (const cls of EDIT_CHILD_CLASSES) {
    const clsBuf = encodeUtf16CString(cls);
    const child = BigInt(
      (User32Impl.FindWindowExW(parentHwnd, 0n, clsBuf as any, null) as any) ??
        0n,
    );
    if (child !== 0n) return child;
  }
  return 0n;
}

/**
 * Enumerates top-level windows on the desktop.
 */
export async function listWindows(options?: {
  includeSystemWindows?: boolean;
  processFilter?: string;
}): Promise<WindowItem[]> {
  const windows: WindowItem[] = [];
  const includeSystem = options?.includeSystemWindows ?? false;
  const filter = options?.processFilter?.toLowerCase().trim();

  for (const win of Window.getWindows()) {
    const title = win.getText();
    const className = win.getClassName();
    if (!title || title.trim().length === 0) continue;
    if (!includeSystem && className && SYSTEM_IME_CLASSES.has(className)) {
      continue;
    }

    if (
      filter &&
      !title.toLowerCase().includes(filter) &&
      !(className && className.toLowerCase().includes(filter))
    ) {
      continue;
    }

    const [tid, pid] = win.getThreadProcessId();
    const rect = win.getRect();
    const width = rect ? rect.right - rect.left : 0;
    const height = rect ? rect.bottom - rect.top : 0;
    const editChild = findEditChildHwnd(win.rawHandle);

    windows.push({
      hwnd: `0x${win.rawHandle.toString(16)}`,
      ...(editChild !== 0n ? { editHwnd: `0x${editChild.toString(16)}` } : {}),
      title,
      pid,
      tid,
      className,
      rect: rect ? { ...rect, width, height } : undefined,
    });
  }

  return windows;
}

async function resolveTargetWindowHwnd(options: {
  hwnd?: string;
  pid?: number;
  title?: string;
  windowTitle?: string;
}): Promise<bigint> {
  if (options.hwnd) {
    return BigInt(options.hwnd);
  }

  const titleQuery = options.title ?? options.windowTitle;
  if (options.pid || titleQuery) {
    const windows = await listWindows({ includeSystemWindows: false });
    const query = titleQuery?.toLowerCase();
    const match = windows.find(
      (w) =>
        (options.pid !== undefined && w.pid === options.pid) ||
        (query !== undefined &&
          (w.title.toLowerCase().includes(query) ||
            (w.className && w.className.toLowerCase().includes(query)))),
    );
    if (match) {
      return BigInt(match.hwnd);
    }
  }

  return 0n;
}

function buildBmpBuffer(
  width: number,
  height: number,
  bgraBuffer: Buffer,
): Buffer {
  const pixelBytes = bgraBuffer.length;
  const bmp = Buffer.allocUnsafe(54 + pixelBytes);
  bmp.write('BM', 0, 'ascii');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(0, 6);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(-height, 22); // top-down
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(32, 28);
  bmp.writeUInt32LE(0, 30); // BI_RGB
  bmp.writeUInt32LE(pixelBytes, 34);
  bmp.fill(0, 38, 54);
  bgraBuffer.copy(bmp, 54);
  return bmp;
}

/**
 * Encodes a top-down 32-bit BGRA buffer to PNG via Bun 1.5's native `Bun.Image`.
 */
export async function encodePng(
  width: number,
  height: number,
  bgraBuffer: Buffer,
): Promise<Buffer> {
  const bmp = buildBmpBuffer(width, height, bgraBuffer);
  return Buffer.from(await new Bun.Image(bmp).png().bytes());
}

/**
 * Captures a PNG screenshot of the desktop or a target window.
 * Only writes to disk when `outputPath` is explicitly provided (avoids cluttering cwd).
 */
export async function takeScreenshot(options: {
  pid?: number;
  hwnd?: string;
  title?: string;
  windowTitle?: string;
  outputPath?: string;
}): Promise<{
  success: boolean;
  width?: number;
  height?: number;
  filePath?: string;
  base64?: string;
  mimeType: 'image/png';
}> {
  let hwnd = await resolveTargetWindowHwnd(options);

  if (hwnd === 0n) {
    hwnd = BigInt((User32Impl.GetDesktopWindow() as any) ?? 0n);
  }

  let width = 0;
  let height = 0;

  if (hwnd && hwnd !== 0n) {
    const win = new Window(hwnd);
    const rect = win.getRect();
    if (rect) {
      width = rect.right - rect.left;
      height = rect.bottom - rect.top;
    }
  }

  if (width <= 0 || height <= 0) {
    width = User32Impl.GetSystemMetrics(0) || 1920;
    height = User32Impl.GetSystemMetrics(1) || 1080;
  }

  const hdcTarget =
    hwnd && hwnd !== 0n ? User32Impl.GetDC(hwnd) : User32Impl.GetDC(0n);

  const Gdi = Gdi32Impl as any;
  const hdcMem = Gdi.CreateCompatibleDC(hdcTarget);
  const hBitmap = Gdi.CreateCompatibleBitmap(hdcTarget, width, height);
  Gdi.SelectObject(hdcMem, hBitmap);

  const SRCCOPY = 0x00cc0020;
  Gdi.BitBlt(hdcMem, 0, 0, width, height, hdcTarget, 0, 0, SRCCOPY);

  // If this window has child controls (e.g. Notepad's Edit child), also blit the child control onto the surface
  if (hwnd && hwnd !== 0n) {
    const editChild = findEditChildHwnd(hwnd);
    if (editChild && editChild !== 0n) {
      const childWin = new Window(editChild);
      const childRect = childWin.getRect();
      const parentWin = new Window(hwnd);
      const parentRect = parentWin.getRect();
      if (childRect && parentRect) {
        const relX = childRect.left - parentRect.left;
        const relY = childRect.top - parentRect.top;
        const childW = childRect.right - childRect.left;
        const childH = childRect.bottom - childRect.top;
        const hdcChild = User32Impl.GetDC(editChild);
        if (hdcChild) {
          Gdi.BitBlt(
            hdcMem,
            relX,
            relY,
            childW,
            childH,
            hdcChild,
            0,
            0,
            SRCCOPY,
          );
          User32Impl.ReleaseDC(editChild, hdcChild);
        }
      }
    }
  }

  const bmpBuffer = Buffer.allocUnsafe(54 + width * height * 4);
  bmpBuffer.write('BM', 0, 'ascii');
  bmpBuffer.writeUInt32LE(bmpBuffer.length, 2);
  bmpBuffer.writeUInt32LE(0, 6);
  bmpBuffer.writeUInt32LE(54, 10);
  const bmi = bmpBuffer.subarray(14, 54);
  bmi.fill(0);
  bmi.writeUInt32LE(40, 0);
  bmi.writeInt32LE(width, 4);
  bmi.writeInt32LE(-height, 8); // top-down
  bmi.writeUInt16LE(1, 12);
  bmi.writeUInt16LE(32, 14);
  bmi.writeUInt32LE(0, 16);
  bmi.writeUInt32LE(width * height * 4, 20);

  const pixelBuffer = bmpBuffer.subarray(54);
  Gdi.GetDIBits(hdcMem, hBitmap, 0, height, pixelBuffer, bmi, 0);

  Gdi.DeleteObject(hBitmap);
  Gdi.DeleteDC(hdcMem);
  if (hdcTarget) {
    User32Impl.ReleaseDC(hwnd && hwnd !== 0n ? hwnd : 0n, hdcTarget);
  }

  const pngBuffer = Buffer.from(await new Bun.Image(bmpBuffer).png().bytes());
  let outPath: string | undefined;
  if (options.outputPath) {
    outPath = resolve(process.cwd(), options.outputPath);
    writeFileSync(outPath, pngBuffer);
  }

  return {
    success: true,
    width,
    height,
    ...(outPath ? { filePath: outPath } : {}),
    base64: pngBuffer.toString('base64'),
    mimeType: 'image/png',
  };
}
