import { deflateSync, inflateSync } from "node:zlib";

// Imagen que WhatsApp acepta: JPEG, o PNG de 8 bits por canal RGB/RGBA sin
// entrelazar. El QR de pey llega como PNG en escala de grises de 1 bit y Meta
// lo rechaza después de aceptarlo (131053 «Image is invalid»). Aquí se
// convierte, sin dependencias, a PNG RGB de 8 bits (la transparencia se
// compone sobre blanco). Lo que no se puede leer lanza `InvalidImageError`
// con el tamaño y los primeros bytes (nunca la imagen).

export type WhatsappImage = {
  bytes: Buffer;
  mime: "image/png" | "image/jpeg";
  filename: string;
};

export class InvalidImageError extends Error {
  override name = "InvalidImageError";
  constructor(reason: string, input: Uint8Array) {
    const magic = Buffer.from(input.subarray(0, 8)).toString("hex");
    super(`Invalid image: ${reason} bytes=${input.length} magic=${magic}`);
  }
}

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
/** Tope de píxeles para no inflar una imagen enorme en memoria (≈ 4000×4000). */
const MAX_PIXELS = 16_000_000;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data)
    c = (CRC_TABLE[(c ^ byte) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Quita un prefijo `data:image/…;base64,` y decodifica el base64. */
export function decodeBase64Image(value: string): Buffer {
  return Buffer.from(
    value.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, ""),
    "base64",
  );
}

type Png = {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  palette?: Buffer;
  transparency?: Buffer;
  data: Buffer;
};

const CHANNELS: Readonly<Record<number, number>> = {
  0: 1, // gris
  2: 3, // RGB
  3: 1, // paleta
  4: 2, // gris + alfa
  6: 4, // RGBA
};
const DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

function readPng(input: Buffer): Png {
  if (input.length < 8 || !input.subarray(0, 8).equals(SIGNATURE))
    throw new InvalidImageError("not_png", input);
  let offset = 8;
  let header: Omit<Png, "data" | "palette" | "transparency"> | undefined;
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  const idat: Buffer[] = [];
  let ended = false;
  while (offset + 12 <= input.length) {
    const length = input.readUInt32BE(offset);
    const type = input.toString("latin1", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (length > 0x7fffffff || end > input.length)
      throw new InvalidImageError("truncated", input);
    const body = input.subarray(offset + 8, offset + 8 + length);
    const expected = input.readUInt32BE(offset + 8 + length);
    if (crc32(input.subarray(offset + 4, offset + 8 + length)) !== expected)
      throw new InvalidImageError("bad_crc", input);
    if (type === "IHDR") {
      if (length !== 13) throw new InvalidImageError("bad_header", input);
      header = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        bitDepth: body[8] as number,
        colorType: body[9] as number,
        interlace: body[12] as number,
      };
      if (body[10] !== 0 || body[11] !== 0)
        throw new InvalidImageError("bad_header", input);
    } else if (type === "PLTE") palette = Buffer.from(body);
    else if (type === "tRNS") transparency = Buffer.from(body);
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") {
      ended = true;
      break;
    }
    offset = end;
  }
  if (!header || !ended || idat.length === 0)
    throw new InvalidImageError("incomplete", input);
  const { width, height, bitDepth, colorType, interlace } = header;
  if (
    width === 0 ||
    height === 0 ||
    width * height > MAX_PIXELS ||
    !DEPTHS[colorType]?.includes(bitDepth) ||
    (colorType === 3 && !palette)
  )
    throw new InvalidImageError("unsupported_format", input);
  if (interlace !== 0) throw new InvalidImageError("interlaced", input);
  let data: Buffer;
  try {
    data = inflateSync(Buffer.concat(idat));
  } catch {
    throw new InvalidImageError("bad_data", input);
  }
  return {
    ...header,
    ...(palette ? { palette } : {}),
    ...(transparency ? { transparency } : {}),
    data,
  };
}

/** Deshace los filtros de PNG (sin entrelazar): una fila de bytes por línea. */
function unfilter(png: Png, input: Buffer): Buffer {
  const channels = CHANNELS[png.colorType] as number;
  const bitsPerPixel = channels * png.bitDepth;
  const stride = Math.ceil((png.width * bitsPerPixel) / 8);
  const bpp = Math.max(1, bitsPerPixel >> 3);
  if (png.data.length < (stride + 1) * png.height)
    throw new InvalidImageError("short_data", input);
  const out = Buffer.alloc(stride * png.height);
  for (let y = 0; y < png.height; y++) {
    const filter = png.data[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const raw = png.data[src + x] as number;
      const a = x >= bpp ? (out[row + x - bpp] as number) : 0;
      const b = y > 0 ? (out[prev + x] as number) : 0;
      const c = y > 0 && x >= bpp ? (out[prev + x - bpp] as number) : 0;
      let value: number;
      switch (filter) {
        case 0:
          value = raw;
          break;
        case 1:
          value = raw + a;
          break;
        case 2:
          value = raw + b;
          break;
        case 3:
          value = raw + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          value = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          throw new InvalidImageError("bad_filter", input);
      }
      out[row + x] = value & 0xff;
    }
  }
  return out;
}

/** RGB de 8 bits por canal; la transparencia se compone sobre blanco. */
export function toRgb8(input: Buffer): {
  width: number;
  height: number;
  rgb: Buffer;
} {
  const png = readPng(input);
  const rows = unfilter(png, input);
  const { width, height, bitDepth, colorType } = png;
  const channels = CHANNELS[colorType] as number;
  const stride = Math.ceil((width * channels * bitDepth) / 8);
  const max = (1 << bitDepth) - 1;
  // Una muestra (canal `i` del píxel `x` de la fila `y`) en su profundidad original.
  const sample = (y: number, x: number, i: number): number => {
    const row = y * stride;
    if (bitDepth === 8) return rows[row + x * channels + i] as number;
    if (bitDepth === 16) return rows.readUInt16BE(row + (x * channels + i) * 2);
    const bit = (x * channels + i) * bitDepth;
    const byte = rows[row + (bit >> 3)] as number;
    return (byte >> (8 - bitDepth - (bit & 7))) & max;
  };
  const to8 = (v: number) =>
    bitDepth === 16 ? v >> 8 : Math.round((v * 255) / max);
  const t = png.transparency;
  const keyGray =
    colorType === 0 && t && t.length >= 2 ? t.readUInt16BE(0) : -1;
  const keyRgb =
    colorType === 2 && t && t.length >= 6
      ? [t.readUInt16BE(0), t.readUInt16BE(2), t.readUInt16BE(4)]
      : undefined;
  const rgb = Buffer.alloc(width * height * 3);
  const put = (o: number, r: number, g: number, b: number, alpha: number) => {
    // Sobre blanco: c·α + 255·(1−α).
    rgb[o] = Math.round((r * alpha + 255 * (255 - alpha)) / 255);
    rgb[o + 1] = Math.round((g * alpha + 255 * (255 - alpha)) / 255);
    rgb[o + 2] = Math.round((b * alpha + 255 * (255 - alpha)) / 255);
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      switch (colorType) {
        case 0: {
          const raw = sample(y, x, 0);
          const v = to8(raw);
          put(o, v, v, v, raw === keyGray ? 0 : 255);
          break;
        }
        case 2: {
          const r = sample(y, x, 0);
          const g = sample(y, x, 1);
          const b = sample(y, x, 2);
          const clear =
            keyRgb && r === keyRgb[0] && g === keyRgb[1] && b === keyRgb[2];
          put(o, to8(r), to8(g), to8(b), clear ? 0 : 255);
          break;
        }
        case 3: {
          const index = sample(y, x, 0);
          const palette = png.palette as Buffer;
          if (index * 3 + 2 >= palette.length)
            throw new InvalidImageError("bad_palette", input);
          const alpha = t && index < t.length ? (t[index] as number) : 255;
          put(
            o,
            palette[index * 3] as number,
            palette[index * 3 + 1] as number,
            palette[index * 3 + 2] as number,
            alpha,
          );
          break;
        }
        case 4: {
          const v = to8(sample(y, x, 0));
          put(o, v, v, v, to8(sample(y, x, 1)));
          break;
        }
        default: {
          put(
            o,
            to8(sample(y, x, 0)),
            to8(sample(y, x, 1)),
            to8(sample(y, x, 2)),
            to8(sample(y, x, 3)),
          );
        }
      }
    }
  }
  return { width, height, rgb };
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

/** PNG RGB de 8 bits, sin entrelazar, filtro 0 en cada fila. */
export function encodeRgb8Png(width: number, height: number, rgb: Buffer) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++)
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Deja la imagen lista para WhatsApp: un JPEG o un PNG RGB/RGBA de 8 bits sin
 * entrelazar pasan tal cual; cualquier otro PNG se convierte a RGB de 8 bits.
 */
export function whatsappImage(input: Buffer): WhatsappImage {
  if (
    input.length >= 3 &&
    input[0] === 0xff &&
    input[1] === 0xd8 &&
    input[2] === 0xff
  )
    return { bytes: input, mime: "image/jpeg", filename: "codi-qr.jpg" };
  const png = readPng(input);
  if (png.bitDepth === 8 && (png.colorType === 2 || png.colorType === 6))
    return { bytes: input, mime: "image/png", filename: "codi-qr.png" };
  const { width, height, rgb } = toRgb8(input);
  return {
    bytes: encodeRgb8Png(width, height, rgb),
    mime: "image/png",
    filename: "codi-qr.png",
  };
}
