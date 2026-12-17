import type { BrushMask, BrushMaskRle, SegPolygon } from '../../../../api/types';
import { isValidRegionId } from './regions';

/**
 * Pure TypeScript mirror of the backend brush-mask codec
 * (`backend/app/services/imaging.py`):
 *  - base64 of unsigned LEB128 alternating run lengths, starting with background (0)
 *  - run lengths sum to width * height
 *  - strictly canonical base64/varints and hard payload limits
 */
export const MAX_BRUSH_MASKS = 200;
export const MAX_BRUSH_DIMENSION = 65535;
export const MAX_BRUSH_PIXELS_PER_MASK = 40_000_000;
export const MAX_BRUSH_RUNS_PER_MASK = 100_000;
export const MAX_BRUSH_ENCODED_BYTES_PER_MASK = 1_000_000;
// Aggregate limits enforced by backend `validate_brush_masks` across the entire brush list.
export const MAX_TOTAL_BRUSH_PIXELS = 100_000_000;
export const MAX_TOTAL_BRUSH_RUNS = 500_000;
export const MAX_TOTAL_BRUSH_ENCODED_BYTES = 2_000_000;

export interface DecodeRleOptions {
  maxRuns?: number;
  maxEncodedBytes?: number;
}

export interface BrushMaskAggregateTotals {
  totalPixels: number;
  totalRuns: number;
  totalEncodedBytes: number;
}

export interface BrushMaskAggregateLimits {
  maxTotalPixels?: number;
  maxTotalRuns?: number;
  maxTotalEncodedBytes?: number;
}

export interface BrushMaskValidationOptions extends BrushMaskAggregateLimits {
  validClassIds?: ReadonlySet<number>;
  /** Optional polygons when a draft preflight also checks the shared region-id namespace. */
  polygons?: readonly SegPolygon[];
}

/** User-facing validation error (mirrors backend `invalid_annotation` brush rejections). */
export class BrushMaskValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrushMaskValidationError';
  }
}

function regionLabel(prefix: string | undefined): string {
  if (prefix?.startsWith('brush_mask')) return '画笔区域';
  if (prefix?.startsWith('polygon')) return '多边形';
  if (prefix?.startsWith('box')) return '目标框';
  return '标注';
}

const RLE_ERROR_TRANSLATIONS: Array<{
  pattern: RegExp;
  format: (match: RegExpExecArray) => string;
}> = [
  {
    pattern: /^too many brush masks \(max (\d+)\)$/i,
    format: (m) => `画笔区域数量过多（最多 ${m[1]}）`,
  },
  {
    pattern: /^brush masks cover too many pixels \(max (\d+)\)$/i,
    format: (m) => `画笔掩码覆盖像素过多（最多 ${m[1]} 像素）`,
  },
  {
    pattern: /^too many total brush mask runs \(max (\d+)\)$/i,
    format: (m) => `画笔掩码 RLE 游程总数过多（最多 ${m[1]}）`,
  },
  {
    pattern: /^brush mask data too large \(max (\d+) bytes\)$/i,
    format: (m) => `画笔掩码编码数据总大小超出上限（最多 ${m[1]} 字节）`,
  },
  {
    pattern: /^brush mask too large \(max (\d+) pixels\)$/i,
    format: (m) => `画笔掩码过大（单张最多 ${m[1]} 像素）`,
  },
  {
    pattern: /^.*mask too large \(max (\d+) pixels\)$/i,
    format: (m) => `画笔掩码过大（单张最多 ${m[1]} 像素）`,
  },
  {
    pattern: /^too many rle runs \(max (\d+)\)$/i,
    format: (m) => `画笔掩码 RLE 游程数过多（单张最多 ${m[1]}）`,
  },
  {
    pattern: /^rle data too large$/i,
    format: () => `画笔掩码编码数据过大（单张最多 ${MAX_BRUSH_ENCODED_BYTES_PER_MASK} 字节）`,
  },
  {
    pattern: /^rle data must be a non-empty base64 string$/i,
    format: () => '画笔掩码 RLE 数据不能为空',
  },
  {
    pattern: /^rle data must be canonical base64$/i,
    format: () => '画笔掩码 RLE 数据不是合法的 Base64',
  },
  {
    pattern: /^rle data must not be empty$/i,
    format: () => '画笔掩码 RLE 数据不能为空',
  },
  {
    pattern: /^rle runs must be a non-empty list$/i,
    format: () => '画笔掩码 RLE 游程不能为空',
  },
  {
    pattern: /^rle run lengths must be non-negative integers$/i,
    format: () => '画笔掩码 RLE 游程长度无效',
  },
  {
    pattern: /^rle runs must sum to width\*height$/i,
    format: () => '画笔掩码 RLE 游程总和不等于宽×高',
  },
  {
    pattern: /^rle runs exceed width\*height$/i,
    format: () => '画笔掩码 RLE 游程总和超过宽×高',
  },
  {
    pattern: /^rle run exceeds total pixel count$/i,
    format: () => '画笔掩码 RLE 游程超过总像素数',
  },
  {
    pattern: /^rle varint is too long$/i,
    format: () => '画笔掩码 RLE 变长整数过长',
  },
  {
    pattern: /^truncated rle varint$/i,
    format: () => '画笔掩码 RLE 数据被截断',
  },
  {
    pattern: /^non-canonical rle varint$/i,
    format: () => '画笔掩码 RLE 变长整数不规范',
  },
  {
    pattern: /^mask width out of range \(1\.\.(\d+)\)$/i,
    format: (m) => `画笔掩码宽度超出范围（1..${m[1]}）`,
  },
  {
    pattern: /^mask height out of range \(1\.\.(\d+)\)$/i,
    format: (m) => `画笔掩码高度超出范围（1..${m[1]}）`,
  },
  {
    pattern: /^mask width must be a positive integer$/i,
    format: () => '画笔掩码宽度必须为正整数',
  },
  {
    pattern: /^mask height must be a positive integer$/i,
    format: () => '画笔掩码高度必须为正整数',
  },
  {
    pattern: /^class id (\S+) out of range$/i,
    format: (m) => `标签 ID ${m[1]} 超出范围（0..255）`,
  },
  {
    pattern: /^invalid class id$/i,
    format: () => '标签 ID 无效（需为 0..255 的整数）',
  },
  {
    pattern: /^missing class id$/i,
    format: () => '缺少标签 ID',
  },
  {
    pattern: /^conf must be in \[0,1\]$/i,
    format: () => '置信度必须在 0 到 1 之间',
  },
  {
    pattern: /^conf must be numeric$/i,
    format: () => '置信度必须为数字',
  },
  {
    pattern: /^conf must be finite$/i,
    format: () => '置信度必须为有限数值',
  },
  {
    pattern: /^id must match \[A-Za-z0-9_-\]\{1,64\}$/i,
    format: () => '区域 ID 只能包含字母、数字、下划线和连字符，长度须为 1-64',
  },
  {
    pattern: /^duplicate region id (.+)$/i,
    format: (m) => `区域 ID ${m[1].replace(/^'|'$/g, '')} 重复`,
  },
  {
    pattern: /^must be an object$/i,
    format: () => '标注格式无效',
  },
  {
    pattern: /^mask must be an object$/i,
    format: () => '画笔掩码格式无效',
  },
  {
    pattern: /^(brush_mask|polygon|box)\[\d+\] unknown class id (\S+)$/i,
    format: (m) => `${regionLabel(m[1])}使用了未知标签 ID ${m[2]}`,
  },
  {
    pattern: /^unknown class id (\S+)$/i,
    format: (m) => `画笔区域使用了未知标签 ID ${m[1]}`,
  },
  {
    pattern: /^brush_mask\[\d+\] mask format must be 'rle'$/i,
    format: () => '画笔掩码格式必须为 RLE',
  },
  {
    pattern: /^mask format must be 'rle'$/i,
    format: () => '画笔掩码格式必须为 RLE',
  },
  {
    pattern: /^all brush masks must share the same dimensions$/i,
    format: () => '所有画笔掩码必须使用相同的宽高',
  },
  {
    pattern: /^brush_mask\[\d+\] mask width .* does not match item width .*$/i,
    format: () => '画笔掩码宽度与样本宽度不一致',
  },
  {
    pattern: /^brush_mask\[\d+\] mask height .* does not match item height .*$/i,
    format: () => '画笔掩码高度与样本高度不一致',
  },
  {
    pattern: /^brush_masks must be a list$/i,
    format: () => '画笔区域列表格式无效',
  },
];

/**
 * Translate backend/codec brush validation errors into a readable user-facing message.
 * Returns null when the error is not a known brush validation message.
 */
function translateExactRleError(msg: string): string | null {
  for (const entry of RLE_ERROR_TRANSLATIONS) {
    const match = entry.pattern.exec(msg);
    if (match) return entry.format(match);
  }
  return null;
}

export function translateRleError(raw: string): string | null {
  const msg = raw.trim();
  const direct = translateExactRleError(msg);
  if (direct !== null) return direct;
  // Backend shape errors are prefixed with the record path (`brush_mask[0] ...`,
  // `polygon[0] ...`). Match the shared body rules after removing that prefix.
  const prefixed = /^(?:brush_mask|polygon|box)\[\d+\]\s+(.+)$/i.exec(msg);
  return prefixed ? translateExactRleError(prefixed[1]) : null;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? B64_ALPHABET[b2 & 0x3f] : '=';
  }
  return out;
}

function base64ToBytes(data: string, maxBytes: number): Uint8Array {
  if (typeof data !== 'string' || data.length === 0) {
    throw new Error('rle data must be a non-empty base64 string');
  }
  const maxChars = Math.ceil(maxBytes / 3) * 4;
  if (data.length > maxChars) throw new Error('rle data too large');
  if (data.length % 4 !== 0) throw new Error('rle data must be canonical base64');
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const contentLen = data.length - pad;
  for (let i = 0; i < contentLen; i++) {
    const code = data.charCodeAt(i);
    if (code >= 128 || B64_LOOKUP[code] < 0) {
      throw new Error('rle data must be canonical base64');
    }
  }
  for (let i = contentLen; i < data.length; i++) {
    if (data.charCodeAt(i) !== 61 /* '=' */) {
      throw new Error('rle data must be canonical base64');
    }
  }
  // Padding can only be present in the final quantum.
  for (let i = 0; i < contentLen; i++) {
    if (data.charCodeAt(i) === 61) throw new Error('rle data must be canonical base64');
  }

  const outLen = (data.length / 4) * 3 - pad;
  if (outLen <= 0) throw new Error('rle data must not be empty');
  if (outLen > maxBytes) throw new Error('rle data too large');
  const bytes = new Uint8Array(outLen);
  let oi = 0;
  for (let i = 0; i < data.length; i += 4) {
    const c0 = B64_LOOKUP[data.charCodeAt(i)];
    const c1 = B64_LOOKUP[data.charCodeAt(i + 1)];
    const c2 = data.charAt(i + 2) === '=' ? 0 : B64_LOOKUP[data.charCodeAt(i + 2)];
    const c3 = data.charAt(i + 3) === '=' ? 0 : B64_LOOKUP[data.charCodeAt(i + 3)];
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (oi < outLen) bytes[oi++] = (triple >> 16) & 0xff;
    if (oi < outLen) bytes[oi++] = (triple >> 8) & 0xff;
    if (oi < outLen) bytes[oi++] = triple & 0xff;
  }
  // Reject non-canonical padding bits / overlong forms.
  if (bytesToBase64(bytes) !== data) {
    throw new Error('rle data must be canonical base64');
  }
  return bytes;
}

function validateDimension(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_BRUSH_DIMENSION) {
    throw new Error(`${label} out of range (1..${MAX_BRUSH_DIMENSION})`);
  }
  return value;
}

export function encodeRleRuns(runs: readonly number[]): string {
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new Error('rle runs must be a non-empty list');
  }
  const bytes: number[] = [];
  for (const run of runs) {
    if (!Number.isSafeInteger(run) || run < 0) {
      throw new Error('rle run lengths must be non-negative integers');
    }
    let value = run;
    while (true) {
      const byte = value % 128;
      value = Math.floor(value / 128);
      if (value > 0) bytes.push(byte | 0x80);
      else {
        bytes.push(byte);
        break;
      }
    }
  }
  return bytesToBase64(Uint8Array.from(bytes));
}

export function decodeRleRuns(
  data: string,
  width: number,
  height: number,
  opts: DecodeRleOptions = {},
): number[] {
  const w = validateDimension(width, 'mask width');
  const h = validateDimension(height, 'mask height');
  const totalPixels = w * h;
  if (totalPixels > MAX_BRUSH_PIXELS_PER_MASK) {
    throw new Error(`brush mask too large (max ${MAX_BRUSH_PIXELS_PER_MASK} pixels)`);
  }
  const maxRuns = opts.maxRuns ?? MAX_BRUSH_RUNS_PER_MASK;
  const maxEncodedBytes = opts.maxEncodedBytes ?? MAX_BRUSH_ENCODED_BYTES_PER_MASK;
  const raw = base64ToBytes(data, maxEncodedBytes);
  const runs: number[] = [];
  let total = 0;
  let i = 0;
  while (i < raw.length) {
    if (runs.length >= maxRuns) {
      throw new Error(`too many rle runs (max ${maxRuns})`);
    }
    const start = i;
    let shift = 0;
    let value = 0;
    while (true) {
      if (shift > 28) throw new Error('rle varint is too long');
      if (i >= raw.length) throw new Error('truncated rle varint');
      const byte = raw[i++];
      // Use arithmetic rather than 32-bit bitwise ops: the 5th LEB128 byte sits at shift 28.
      value += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) break;
      shift += 7;
    }
    // Canonical LEB128 uses the fewest bytes; an overlong encoding ends in 0.
    if (i - start > 1 && raw[i - 1] === 0) {
      throw new Error('non-canonical rle varint');
    }
    if (value > totalPixels) throw new Error('rle run exceeds total pixel count');
    total += value;
    if (total > totalPixels) throw new Error('rle runs exceed width*height');
    runs.push(value);
  }
  if (total !== totalPixels) throw new Error('rle runs must sum to width*height');
  return runs;
}

/** Convert alternating RLE runs to a 0/1 bitmap (odd runs are foreground). */
export function runsToMaskBits(
  runs: readonly number[],
  width: number,
  height: number,
): Uint8Array {
  const total = width * height;
  const bits = new Uint8Array(total);
  let pos = 0;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (i % 2 === 1 && run > 0) bits.fill(1, pos, Math.min(total, pos + run));
    pos += run;
  }
  return bits;
}

export function decodeMaskBits(
  data: string,
  width: number,
  height: number,
  opts?: DecodeRleOptions,
): Uint8Array {
  return runsToMaskBits(decodeRleRuns(data, width, height, opts), width, height);
}

/** Encode a 0/1 bitmap as alternating runs starting with background (0). */
export function encodeMaskBitsToRle(bits: Uint8Array, width: number, height: number): string {
  const w = validateDimension(width, 'mask width');
  const h = validateDimension(height, 'mask height');
  const total = w * h;
  if (bits.length !== total) {
    throw new Error('mask bits length must equal width*height');
  }
  if (total > MAX_BRUSH_PIXELS_PER_MASK) {
    throw new Error(`brush mask too large (max ${MAX_BRUSH_PIXELS_PER_MASK} pixels)`);
  }
  const runs: number[] = [];
  let expected = 0;
  let count = 0;
  for (let i = 0; i < total; i++) {
    const bit = bits[i] ? 1 : 0;
    if (bit === expected) {
      count += 1;
    } else {
      runs.push(count);
      count = 1;
      expected = bit;
    }
  }
  runs.push(count);
  if (runs.length > MAX_BRUSH_RUNS_PER_MASK) {
    throw new Error(`too many rle runs (max ${MAX_BRUSH_RUNS_PER_MASK})`);
  }
  const data = encodeRleRuns(runs);
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const rawBytes = (data.length / 4) * 3 - pad;
  if (rawBytes > MAX_BRUSH_ENCODED_BYTES_PER_MASK) {
    throw new Error('rle data too large');
  }
  return data;
}

export function verifyRleMask(
  mask: BrushMaskRle,
  opts: DecodeRleOptions & { expectedWidth?: number; expectedHeight?: number } = {},
): number[] {
  if (!mask || typeof mask !== 'object') throw new Error('mask must be an object');
  if (mask.format !== 'rle') throw new Error("mask format must be 'rle'");
  const width = validateDimension(mask.width, 'mask width');
  const height = validateDimension(mask.height, 'mask height');
  if (opts.expectedWidth !== undefined && width !== opts.expectedWidth) {
    throw new Error('mask width does not match item width');
  }
  if (opts.expectedHeight !== undefined && height !== opts.expectedHeight) {
    throw new Error('mask height does not match item height');
  }
  return decodeRleRuns(mask.data, width, height, opts);
}

/** Decoded payload byte count for a canonical base64 string (what backend `raw_size` counts). */
function base64DecodedByteLength(data: string): number {
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - pad;
}

/**
 * Enforce the backend aggregate brush-mask limits (100MP pixels, 500k runs, 2MB encoded).
 * Mirrors `validate_brush_masks` check order: pixels per mask/total, then runs, then bytes.
 */
export function assertBrushMaskAggregateLimits(
  totals: BrushMaskAggregateTotals,
  limits: BrushMaskAggregateLimits = {},
): void {
  const maxTotalPixels = limits.maxTotalPixels ?? MAX_TOTAL_BRUSH_PIXELS;
  if (totals.totalPixels > maxTotalPixels) {
    throw new BrushMaskValidationError(
      `画笔掩码覆盖像素过多（最多 ${maxTotalPixels} 像素，当前 ${totals.totalPixels}）`,
    );
  }
  const maxTotalRuns = limits.maxTotalRuns ?? MAX_TOTAL_BRUSH_RUNS;
  if (totals.totalRuns > maxTotalRuns) {
    throw new BrushMaskValidationError(
      `画笔掩码 RLE 游程总数过多（最多 ${maxTotalRuns}，当前 ${totals.totalRuns}）`,
    );
  }
  const maxTotalEncodedBytes = limits.maxTotalEncodedBytes ?? MAX_TOTAL_BRUSH_ENCODED_BYTES;
  if (totals.totalEncodedBytes > maxTotalEncodedBytes) {
    throw new BrushMaskValidationError(
      `画笔掩码编码数据总大小超出上限（最多 ${maxTotalEncodedBytes} 字节，当前 ${totals.totalEncodedBytes}）`,
    );
  }
}

function assertOptionalRegionId(raw: unknown, label: string, seen: Set<string>): void {
  if (!raw || typeof raw !== 'object') return;
  const value = (raw as { id?: unknown }).id;
  if (value === undefined || value === null) return;
  if (!isValidRegionId(value)) {
    throw new BrushMaskValidationError(`${label} ID 无效（需匹配 [A-Za-z0-9_-]{1,64}）`);
  }
  if (seen.has(value)) {
    throw new BrushMaskValidationError(`${label} 区域 ID ${value} 重复`);
  }
  seen.add(value);
}

function collectPolygonRegionIds(polygons: readonly SegPolygon[]): Set<string> {
  if (!Array.isArray(polygons)) {
    throw new BrushMaskValidationError('多边形列表格式无效');
  }
  const seen = new Set<string>();
  for (let i = 0; i < polygons.length; i++) {
    assertOptionalRegionId(polygons[i], `多边形[${i}]`, seen);
  }
  return seen;
}

/** Validate stable region ids and the annotation-wide uniqueness namespace (polygon + brush). */
export function validateRegionIds(
  polygons: readonly SegPolygon[],
  brushMasks: readonly BrushMask[],
): void {
  const seen = collectPolygonRegionIds(polygons);
  if (!Array.isArray(brushMasks)) {
    throw new BrushMaskValidationError('画笔区域列表格式无效');
  }
  for (let i = 0; i < brushMasks.length; i++) {
    assertOptionalRegionId(brushMasks[i], `画笔区域[${i}]`, seen);
  }
}

function assertValidBrushClassId(
  value: unknown,
  validClassIds: ReadonlySet<number> | undefined,
  label: string,
): void {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new BrushMaskValidationError(`${label}标签 ID 无效（需为 0..255 的整数）`);
  }
  if (value < 0 || value > 255) {
    throw new BrushMaskValidationError(`${label}标签 ID ${value} 超出范围（0..255）`);
  }
  if (validClassIds && !validClassIds.has(value)) {
    throw new BrushMaskValidationError(`画笔区域使用了未知标签 ID ${String(value)}`);
  }
}

function assertConf(conf: unknown, label: string): void {
  if (conf === undefined || conf === null) return;
  if (typeof conf !== 'number' || !Number.isFinite(conf)) {
    throw new BrushMaskValidationError(`${label}置信度必须为 0 到 1 之间的有限数值`);
  }
  if (conf < 0 || conf > 1) {
    throw new BrushMaskValidationError(`${label}置信度必须在 0 到 1 之间`);
  }
}

/**
 * Client-side preflight for saving/submitting brush masks. Validates per-mask codec limits plus
 * backend aggregate limits before any fetch is issued; the backend remains the final validator.
 * Passing `opts.polygons` also mirrors the backend's shared polygon/brush region-id namespace.
 */
export function validateBrushMasksForSave(
  brushMasks: readonly BrushMask[],
  opts: BrushMaskValidationOptions = {},
): BrushMaskAggregateTotals {
  if (!Array.isArray(brushMasks)) {
    throw new BrushMaskValidationError('画笔区域列表格式无效');
  }
  if (brushMasks.length > MAX_BRUSH_MASKS) {
    throw new BrushMaskValidationError(`画笔区域数量过多（最多 ${MAX_BRUSH_MASKS}）`);
  }
  const totals: BrushMaskAggregateTotals = {
    totalPixels: 0,
    totalRuns: 0,
    totalEncodedBytes: 0,
  };
  const seenRegionIds =
    opts.polygons !== undefined ? collectPolygonRegionIds(opts.polygons) : new Set<string>();
  let commonDimensions: { width: number; height: number } | null = null;
  for (let i = 0; i < brushMasks.length; i++) {
    const brush = brushMasks[i];
    const label = `画笔区域[${i}]`;
    if (!brush || typeof brush !== 'object' || Array.isArray(brush)) {
      throw new BrushMaskValidationError(`${label}格式无效`);
    }
    assertValidBrushClassId(brush.cls, opts.validClassIds, label);
    assertOptionalRegionId(brush, label, seenRegionIds);
    assertConf(brush.conf, label);
    const mask = brush.mask;
    if (!mask || typeof mask !== 'object' || Array.isArray(mask)) {
      throw new BrushMaskValidationError(`${label}缺少掩码`);
    }
    if (mask.format !== 'rle') {
      throw new BrushMaskValidationError('画笔掩码格式必须为 RLE');
    }
    const width = mask.width;
    if (!Number.isInteger(width) || width <= 0 || width > MAX_BRUSH_DIMENSION) {
      throw new BrushMaskValidationError(
        `画笔掩码宽度超出范围（1..${MAX_BRUSH_DIMENSION}）`,
      );
    }
    const height = mask.height;
    if (!Number.isInteger(height) || height <= 0 || height > MAX_BRUSH_DIMENSION) {
      throw new BrushMaskValidationError(
        `画笔掩码高度超出范围（1..${MAX_BRUSH_DIMENSION}）`,
      );
    }
    if (commonDimensions === null) {
      commonDimensions = { width, height };
    } else if (width !== commonDimensions.width || height !== commonDimensions.height) {
      throw new BrushMaskValidationError('所有画笔掩码必须使用相同的宽高');
    }
    const pixels = width * height;
    if (pixels > MAX_BRUSH_PIXELS_PER_MASK) {
      throw new BrushMaskValidationError(
        `画笔掩码过大（单张最多 ${MAX_BRUSH_PIXELS_PER_MASK} 像素）`,
      );
    }
    totals.totalPixels += pixels;
    assertBrushMaskAggregateLimits(totals, opts);

    let runs: number[];
    try {
      runs = decodeRleRuns(mask.data, width, height);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      throw new BrushMaskValidationError(translateRleError(raw) ?? raw);
    }
    totals.totalRuns += runs.length;
    totals.totalEncodedBytes += base64DecodedByteLength(mask.data);
    assertBrushMaskAggregateLimits(totals, opts);
  }
  return totals;
}

export function validateBrushMaskClassIds(
  brushMasks: readonly BrushMask[],
  validClassIds: ReadonlySet<number>,
): void {
  validateBrushMasksForSave(brushMasks, { validClassIds });
}

/** Count foreground pixels without materializing a full-size bitmap. */
export function countRlePaintedPixels(data: string, width: number, height: number): number {
  const runs = decodeRleRuns(data, width, height);
  let count = 0;
  for (let i = 1; i < runs.length; i += 2) count += runs[i];
  return count;
}
