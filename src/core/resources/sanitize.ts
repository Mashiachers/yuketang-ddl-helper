const SENSITIVE_KEY_REGEX =
  /(cookie|csrftoken|csrf|sessionid|session_id|token|authorization|password|passwd|secret|jwt|auth|credential|api_?key)/i;
const SENSITIVE_VALUE_REGEX =
  /(sessionid\s*=|csrftoken\s*=|bearer\s+[a-z0-9._-]+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/i;

const METADATA_ALLOWLIST = new Set<string>([
  'rawType',
  'leafType',
  'coursewareId',
  'lessonId',
  'presentationId',
  'slidesCount',
  'pageCount',
  'duration',
  'isLocked',
  'status',
  'fileExt',
]);

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  middot: '·',
  laquo: '«',
  raquo: '»',
};

const BLOCK_TAG_REGEX =
  /<\/?(?:br|p|div|li|ul|ol|tr|td|th|table|h[1-6]|section|article|header|footer|blockquote|pre|hr)\b[^>]*\/?>/gi;

const DANGEROUS_SCHEME_REGEX = /^\s*(?:javascript|data|vbscript|file|blob|about|ftp):/i;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity[0] === '#') {
      const isHex = entity[1] === 'x' || entity[1] === 'X';
      const codePoint = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return '';
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) return '';
      if (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a) return '';
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return '';
      }
    }
    const mapped = NAMED_ENTITIES[entity.toLowerCase()];
    return mapped !== undefined ? mapped : full;
  });
}

/**
 * Pure TypeScript HTML-to-plain-text sanitizer.
 * Never touches DOM / innerHTML / DOMParser.
 */
export function stripHtmlToText(raw: string): string {
  if (typeof raw !== 'string' || !raw) return '';

  let text = raw
    // Remove HTML comments completely.
    .replace(/<!--[\s\S]*?-->/g, '')
    // Remove executable / non-content containers including their body.
    .replace(/<(script|style|noscript|template|iframe|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    // Remove unclosed script/style tags running to end-of-string.
    .replace(/<(script|style|noscript|template|iframe)\b[^>]*>[\s\S]*$/gi, '')
    // Preserve logical line breaks for block elements.
    .replace(BLOCK_TAG_REGEX, '\n');

  // Iteratively strip any remaining or nested HTML tags until fixed point.
  let previous: string;
  let guard = 0;
  do {
    previous = text;
    text = text.replace(/<[^<>]*>/g, '');
    guard++;
  } while (text !== previous && guard < 16);

  // Strip stray unclosed opening/closing tags at the end.
  text = text.replace(/<\/?[a-zA-Z!?][^>]*$/g, '');

  text = decodeHtmlEntities(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .split('\n')
    .map(line => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return text;
}

/**
 * Validates and normalizes resource URLs.
 * Rejects non-http(s) protocols (javascript:, data:, file:, etc.), control characters,
 * and embedded credentials (user:pass@host). External URLs are permitted only when
 * allowExternalHttps is true and the resolved protocol is https:.
 */
let cachedBaseOrigin = '';
let cachedBaseUrl: URL | undefined;

export function sanitizeResourceUrl(
  raw: unknown,
  origin: string,
  allowExternalHttps = false,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (CONTROL_CHAR_REGEX.test(trimmed)) return undefined;
  if (DANGEROUS_SCHEME_REGEX.test(trimmed)) return undefined;

  let base: URL;
  if (origin === cachedBaseOrigin && cachedBaseUrl) {
    base = cachedBaseUrl;
  } else {
    try {
      base = new URL(origin);
      cachedBaseOrigin = origin;
      cachedBaseUrl = base;
    } catch {
      return undefined;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, base);
  } catch {
    return undefined;
  }

  if (parsed.username || parsed.password) return undefined;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;

  if (parsed.origin === base.origin) {
    return parsed.href;
  }

  if (allowExternalHttps && parsed.protocol === 'https:') {
    return parsed.href;
  }

  return undefined;
}

export function sanitizeMetadata(
  input: Record<string, unknown> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (!input) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!METADATA_ALLOWLIST.has(key)) continue;
    if (SENSITIVE_KEY_REGEX.test(key)) continue;
    if (value === undefined) continue;
    if (value === null || typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === 'string') {
      const cleaned = value.trim();
      if (!cleaned || cleaned.length > 160) continue;
      if (SENSITIVE_VALUE_REGEX.test(cleaned)) continue;
      out[key] = cleaned;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeDiagnosticNote(note: string | undefined): string | undefined {
  if (!note) return undefined;
  const cleaned = note
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(SENSITIVE_VALUE_REGEX, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
}

export function cleanDisplayTitle(raw: string): string {
  return raw
    .replace(/\+-+\+/g, ' - ')
    .replace(/(?<=\p{Script=Han})\+(?=[\p{L}\p{N}])|(?<=[\p{L}\p{N}])\+(?=\p{Script=Han})/gu, ' ')
    .trim();
}
