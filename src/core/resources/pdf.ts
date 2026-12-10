export interface SlideImageInput {
  bytes: Uint8Array;
  mimeType: string;
  width?: number;
  height?: number;
}

export interface JpegPage {
  bytes: Uint8Array;
  width: number;
  height: number;
}

export type SlideImageConverter = (image: SlideImageInput) => Promise<{ bytes: Uint8Array; width?: number; height?: number }>;

const unsupported = () => Object.assign(new Error('Unsupported or invalid slide image'), { code: 'unsupported-format' });
const PDF_BINARY_COMMENT = Uint8Array.of(37, 226, 227, 207, 211, 10);

function jpegInfo(bytes: Uint8Array): { width: number; height: number; colors: number; adobe: boolean } {
  const len = bytes.length;
  if (len < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw unsupported();
  let width = 0;
  let height = 0;
  let colors = 0;
  let hasFrame = false;
  let adobe = false;
  let offset = 2;

  while (offset < len && bytes[offset++] === 0xff) {
    while (offset < len && bytes[offset] === 0xff) offset++;
    if (offset >= len) break;
    const marker = bytes[offset++];
    if (offset + 2 > len) break;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > len) break;

    if (marker === 0xda && hasFrame && length >= 8) {
      const scanStart = offset + length;
      // Fast path: standard JPEGs terminate immediately with FF D9 at EOF.
      if (len - 2 >= scanStart && bytes[len - 2] === 0xff && bytes[len - 1] === 0xd9) {
        return { width, height, colors, adobe };
      }
      for (let end = len - 2; end > scanStart; end--) {
        if (bytes[end] === 0xd9 && bytes[end - 1] === 0xff) {
          return { width, height, colors, adobe };
        }
      }
      break;
    }

    if (marker === 0xee && length >= 14 && !adobe) {
      const p = offset + 2;
      adobe =
        bytes[p] === 0x41 && // 'A'
        bytes[p + 1] === 0x64 && // 'd'
        bytes[p + 2] === 0x6f && // 'o'
        bytes[p + 3] === 0x62 && // 'b'
        bytes[p + 4] === 0x65; // 'e'
    } else if ((marker === 0xc0 || marker === 0xc2) && length >= 8) {
      const h = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const w = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const c = bytes[offset + 7];
      if (bytes[offset + 2] !== 8 || !w || !h || (c !== 1 && c !== 3 && c !== 4) || length !== 8 + 3 * c) break;
      width = w;
      height = h;
      colors = c;
      hasFrame = true;
    }
    offset += length;
  }
  throw unsupported();
}

function writeAscii(target: Uint8Array, offset: number, value: string): number {
  for (let i = 0; i < value.length; i++) {
    target[offset++] = value.charCodeAt(i);
  }
  return offset;
}

export function buildPdfFromJpegPages(
  pages: readonly { bytes: Uint8Array; width?: number; height?: number }[],
  onOutputSize?: (length: number) => void,
): Uint8Array {
  return assemblePdf(pages, onOutputSize);
}

function assemblePdf(pages: readonly { bytes: Uint8Array }[], onOutputSize?: (length: number) => void): Uint8Array {
  const pageCount = pages.length;
  if (pageCount === 0) throw unsupported();

  const parts: Array<string | Uint8Array> = [];
  const offsets = new Array<number>(3 + pageCount * 3);
  offsets[0] = 0;
  let length = 0;

  const pushStr = (value: string) => {
    parts.push(value);
    length += value.length;
  };
  const pushBytes = (value: Uint8Array) => {
    parts.push(value);
    length += value.length;
  };

  pushStr('%PDF-1.4\n');
  pushBytes(PDF_BINARY_COMMENT);

  offsets[1] = length;
  pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  offsets[2] = length;
  const kids = new Array<string>(pageCount);
  for (let i = 0; i < pageCount; i++) kids[i] = (3 + i * 3) + ' 0 R';
  pushStr('2 0 obj\n<< /Type /Pages /Count ' + pageCount + ' /Kids [' + kids.join(' ') + '] >>\nendobj\n');

  for (let index = 0; index < pageCount; index++) {
    const pageBytes = pages[index].bytes;
    const { width, height, colors, adobe } = jpegInfo(pageBytes);
    const pageId = 3 + index * 3;
    // PDF 1.4 bounds page dimensions to 14,400 points. Keep the image stream at full resolution.
    const scale = Math.min(1, 14_400 / Math.max(width, height));
    const pageWidth = (width * scale).toFixed(4);
    const pageHeight = (height * scale).toFixed(4);
    const space = colors === 1 ? 'DeviceGray' : colors === 4 ? 'DeviceCMYK' : 'DeviceRGB';
    const decode = colors === 4 && adobe ? ' /Decode [1 0 1 0 1 0 1 0]' : '';
    const content = 'q\n' + pageWidth + ' 0 0 ' + pageHeight + ' 0 0 cm\n/Slide Do\nQ\n';

    offsets[pageId] = length;
    pushStr(
      pageId + ' 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + pageWidth + ' ' + pageHeight +
      '] /Resources << /XObject << /Slide ' + (pageId + 1) + ' 0 R >> >> /Contents ' + (pageId + 2) +
      ' 0 R >>\nendobj\n',
    );

    offsets[pageId + 1] = length;
    pushStr(
      (pageId + 1) + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + width + ' /Height ' + height +
      ' /ColorSpace /' + space + ' /BitsPerComponent 8 /Filter /DCTDecode /Length ' + pageBytes.length +
      decode + ' >>\nstream\n',
    );
    pushBytes(pageBytes);
    pushStr('\nendstream\nendobj\n');

    offsets[pageId + 2] = length;
    pushStr(
      (pageId + 2) + ' 0 obj\n<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream\nendobj\n',
    );
  }

  const xref = length;
  const xrefLines = new Array<string>(offsets.length + 2);
  xrefLines[0] = 'xref\n0 ' + offsets.length + '\n0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    xrefLines[i] = String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  xrefLines[offsets.length] = 'trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  pushStr(xrefLines.join(''));

  onOutputSize?.(length);
  const result = new Uint8Array(length);
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (typeof part === 'string') {
      pos = writeAscii(result, pos, part);
    } else {
      result.set(part, pos);
      pos += part.length;
    }
  }
  return result;
}

export const convertSlideImageWithCanvas: SlideImageConverter = async image => {
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') throw unsupported();
  const source =
    image.bytes.buffer instanceof ArrayBuffer &&
    image.bytes.byteOffset === 0 &&
    image.bytes.byteLength === image.bytes.buffer.byteLength
      ? image.bytes
      : image.bytes.slice();
  const bitmap = await createImageBitmap(new Blob([source as BlobPart], { type: image.mimeType }));
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw unsupported();
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.95));
    if (!blob || blob.type !== 'image/jpeg') throw unsupported();
    return { bytes: new Uint8Array(await blob.arrayBuffer()), width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
};

export async function prepareSlideImageForPdf(
  image: SlideImageInput,
  converter: SlideImageConverter = convertSlideImageWithCanvas,
): Promise<{ bytes: Uint8Array; width?: number; height?: number }> {
  const bytes = image.bytes;
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return image;
  }
  const isPngBytes =
    bytes.length >= 4 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isWebpBytes =
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  const mime = isPngBytes || isWebpBytes ? '' : image.mimeType.split(';', 1)[0].trim().toLowerCase();
  if (isPngBytes || isWebpBytes || mime === 'image/png' || mime === 'image/webp') {
    try {
      return await converter(image);
    } catch {
      throw unsupported();
    }
  }
  throw unsupported();
}

export async function mergeSlideImagesToPdf(
  images: readonly SlideImageInput[],
  converter: SlideImageConverter = convertSlideImageWithCanvas,
  options: { signal?: AbortSignal; onOutputSize?: (length: number) => void; concurrency?: number } = {},
): Promise<Uint8Array> {
  const count = images.length;
  const pages = new Array<{ bytes: Uint8Array; width?: number; height?: number }>(count);
  const toConvert: number[] = [];

  for (let i = 0; i < count; i++) {
    options.signal?.throwIfAborted();
    const img = images[i];
    if (img.bytes.length >= 2 && img.bytes[0] === 0xff && img.bytes[1] === 0xd8) {
      pages[i] = img;
    } else {
      toConvert.push(i);
    }
  }

  if (toConvert.length > 0) {
    const workerCount = Math.min(Math.max(1, options.concurrency ?? 4), toConvert.length);
    let cursor = 0;
    let firstError: unknown;
    const runWorker = async () => {
      while (cursor < toConvert.length && firstError === undefined) {
        options.signal?.throwIfAborted();
        const pageIndex = toConvert[cursor++];
        try {
          pages[pageIndex] = await prepareSlideImageForPdf(images[pageIndex], converter);
        } catch (err) {
          if (firstError === undefined) firstError = err;
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, runWorker));
    if (firstError !== undefined) throw firstError;
  }

  options.signal?.throwIfAborted();
  return assemblePdf(pages, options.onOutputSize);
}
