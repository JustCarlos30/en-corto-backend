import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  crc32,
  decodeBase64Image,
  InvalidImageError,
  toRgb8,
  whatsappImage,
} from "./whatsapp-image.js";

// PNG armados aquí mismo (sin archivos): el QR de pey es gris de 1 bit, que
// WhatsApp rechaza (131053). Se convierte a RGB de 8 bits y se compara píxel
// por píxel.

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

/** Empaqueta muestras (una por canal) en filas de `bitDepth` bits. */
function pack(
  samples: number[][],
  bitDepth: number,
  width: number,
  channels: number,
) {
  const stride = Math.ceil((width * channels * bitDepth) / 8);
  return samples.map((row) => {
    const out = Buffer.alloc(stride);
    row.forEach((v, i) => {
      if (bitDepth === 8) out[i] = v;
      else if (bitDepth === 16) out.writeUInt16BE(v, i * 2);
      else {
        const bit = i * bitDepth;
        out[bit >> 3] =
          (out[bit >> 3] as number) | (v << (8 - bitDepth - (bit & 7)));
      }
    });
    return out;
  });
}

/** Filtros por fila (Sub, Up, Average, Paeth) para probar el des-filtrado. */
function filterRow(
  type: number,
  row: Buffer,
  prev: Buffer | undefined,
  bpp: number,
): Buffer {
  const out = Buffer.alloc(row.length + 1);
  out[0] = type;
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? (row[x - bpp] as number) : 0;
    const b = prev ? (prev[x] as number) : 0;
    const c = prev && x >= bpp ? (prev[x - bpp] as number) : 0;
    let p = 0;
    if (type === 1) p = a;
    else if (type === 2) p = b;
    else if (type === 3) p = (a + b) >> 1;
    else if (type === 4) {
      const q = a + b - c;
      const pa = Math.abs(q - a);
      const pb = Math.abs(q - b);
      const pc = Math.abs(q - c);
      p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[x + 1] = ((row[x] as number) - p) & 0xff;
  }
  return out;
}

function png(options: {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  rows: Buffer[];
  channels: number;
  extra?: Buffer[];
  interlace?: number;
}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(options.width, 0);
  ihdr.writeUInt32BE(options.height, 4);
  ihdr[8] = options.bitDepth;
  ihdr[9] = options.colorType;
  ihdr[12] = options.interlace ?? 0;
  const bpp = Math.max(1, (options.channels * options.bitDepth) >> 3);
  const filtered = options.rows.map((row, y) =>
    filterRow(y % 5, row, options.rows[y - 1], bpp),
  );
  return Buffer.concat([
    SIG,
    chunk("IHDR", ihdr),
    ...(options.extra ?? []),
    chunk("IDAT", deflateSync(Buffer.concat(filtered))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Lee el IHDR de un PNG: profundidad, tipo de color y entrelazado. */
function ihdr(bytes: Buffer) {
  return { bitDepth: bytes[24], colorType: bytes[25], interlace: bytes[28] };
}

/** QR de juguete: módulos de 3×3 px con un patrón fijo. */
function qrBits(size: number): number[][] {
  return Array.from({ length: size }, (_, y) =>
    Array.from({ length: size }, (_, x) =>
      ((Math.floor(x / 3) * 7 + Math.floor(y / 3) * 3) % 5) % 2 === 0 ? 0 : 1,
    ),
  );
}

describe("imagen para WhatsApp", () => {
  it("convierte un QR gris de 1 bit (como el de pey) a RGB de 8 bits, píxel por píxel", () => {
    const size = 93;
    const bits = qrBits(size);
    const input = png({
      width: size,
      height: size,
      bitDepth: 1,
      colorType: 0,
      channels: 1,
      rows: pack(bits, 1, size, 1),
    });
    expect(ihdr(input)).toMatchObject({ bitDepth: 1, colorType: 0 });
    const out = whatsappImage(input);
    expect(out.mime).toBe("image/png");
    expect(out.filename).toBe("codi-qr.png");
    expect(ihdr(out.bytes)).toEqual({
      bitDepth: 8,
      colorType: 2,
      interlace: 0,
    });
    const { width, height, rgb } = toRgb8(out.bytes);
    expect([width, height]).toEqual([size, size]);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const v = bits[y]?.[x] ? 255 : 0;
        const o = (y * size + x) * 3;
        expect([rgb[o], rgb[o + 1], rgb[o + 2]]).toEqual([v, v, v]);
      }
  });

  it("un QR de 930×930 queda muy por debajo de los 5 MB de WhatsApp", () => {
    const size = 930;
    const input = png({
      width: size,
      height: size,
      bitDepth: 1,
      colorType: 0,
      channels: 1,
      rows: pack(qrBits(size), 1, size, 1),
    });
    const out = whatsappImage(input);
    expect(ihdr(out.bytes)).toMatchObject({ bitDepth: 8, colorType: 2 });
    expect(out.bytes.length).toBeLessThan(1_000_000);
  });

  it.each([2, 4])("gris de %i bits se escala a 0–255", (bitDepth) => {
    const max = (1 << bitDepth) - 1;
    const samples = [[0, max, 1, max - 1, 0]];
    const out = toRgb8(
      png({
        width: 5,
        height: 1,
        bitDepth,
        colorType: 0,
        channels: 1,
        rows: pack(samples, bitDepth, 5, 1),
      }),
    );
    expect([...out.rgb].filter((_, i) => i % 3 === 0)).toEqual(
      (samples[0] as number[]).map((v) => Math.round((v * 255) / max)),
    );
  });

  it("paleta de 2 bits con transparencia se compone sobre blanco", () => {
    const palette = Buffer.from([255, 0, 0, 0, 0, 255, 0, 128, 0]);
    const trns = Buffer.from([255, 0, 128]);
    const out = toRgb8(
      png({
        width: 3,
        height: 2,
        bitDepth: 2,
        colorType: 3,
        channels: 1,
        rows: pack(
          [
            [0, 1, 2],
            [2, 1, 0],
          ],
          2,
          3,
          1,
        ),
        extra: [chunk("PLTE", palette), chunk("tRNS", trns)],
      }),
    );
    const half = (c: number) => Math.round((c * 128 + 255 * 127) / 255);
    expect([...out.rgb.subarray(0, 9)]).toEqual([
      255,
      0,
      0, // rojo opaco
      255,
      255,
      255, // azul transparente → blanco
      half(0),
      half(128),
      half(0), // verde a medias
    ]);
  });

  it("gris + alfa de 8 bits", () => {
    const out = toRgb8(
      png({
        width: 2,
        height: 1,
        bitDepth: 8,
        colorType: 4,
        channels: 2,
        rows: pack([[0, 255, 0, 0]], 8, 2, 2),
      }),
    );
    expect([...out.rgb]).toEqual([0, 0, 0, 255, 255, 255]);
  });

  it("RGB de 16 bits se convierte; RGBA de 16 bits también", () => {
    const rgb16 = whatsappImage(
      png({
        width: 1,
        height: 2,
        bitDepth: 16,
        colorType: 2,
        channels: 3,
        rows: pack(
          [
            [0xffff, 0x8000, 0],
            [0, 0, 0xffff],
          ],
          16,
          1,
          3,
        ),
      }),
    );
    expect(ihdr(rgb16.bytes)).toMatchObject({ bitDepth: 8, colorType: 2 });
    expect([...toRgb8(rgb16.bytes).rgb]).toEqual([255, 128, 0, 0, 0, 255]);
    const rgba16 = whatsappImage(
      png({
        width: 1,
        height: 1,
        bitDepth: 16,
        colorType: 6,
        channels: 4,
        rows: pack([[0, 0, 0, 0]], 16, 1, 4),
      }),
    );
    expect([...toRgb8(rgba16.bytes).rgb]).toEqual([255, 255, 255]);
  });

  it("PNG RGB y RGBA de 8 bits y JPEG pasan tal cual", () => {
    for (const [colorType, channels] of [
      [2, 3],
      [6, 4],
    ] as const) {
      const input = png({
        width: 2,
        height: 2,
        bitDepth: 8,
        colorType,
        channels,
        rows: pack(
          [Array(2 * channels).fill(10), Array(2 * channels).fill(200)],
          8,
          2,
          channels,
        ),
      });
      const out = whatsappImage(input);
      expect(out.bytes).toBe(input);
      expect(out.mime).toBe("image/png");
    }
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]);
    expect(whatsappImage(jpeg)).toEqual({
      bytes: jpeg,
      mime: "image/jpeg",
      filename: "codi-qr.jpg",
    });
  });

  it("quita el prefijo data:image/…;base64,", () => {
    const bytes = Buffer.from([1, 2, 3, 250]);
    expect(
      decodeBase64Image(`data:image/png;base64,${bytes.toString("base64")}`),
    ).toEqual(bytes);
    expect(decodeBase64Image(bytes.toString("base64"))).toEqual(bytes);
  });

  it("lo que no se puede leer lanza con tamaño y bytes mágicos, nunca la imagen", () => {
    const good = png({
      width: 2,
      height: 1,
      bitDepth: 1,
      colorType: 0,
      channels: 1,
      rows: pack([[0, 1]], 1, 2, 1),
    });
    const corrupt = Buffer.from(good);
    corrupt[30] = (corrupt[30] as number) ^ 0xff; // rompe el CRC del IHDR
    const interlaced = png({
      width: 2,
      height: 1,
      bitDepth: 8,
      colorType: 0,
      channels: 1,
      rows: pack([[0, 1]], 8, 2, 1),
      interlace: 1,
    });
    for (const [input, reason] of [
      [Buffer.from("GIF89a-no-soportado"), "not_png"],
      [good.subarray(0, 40), "incomplete"],
      [good.subarray(0, 50), "truncated"],
      [corrupt, "bad_crc"],
      [interlaced, "interlaced"],
    ] as const) {
      let error: unknown;
      try {
        whatsappImage(input);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(InvalidImageError);
      const message = (error as Error).message;
      expect(message).toContain(reason);
      expect(message).toContain(`bytes=${input.length}`);
      expect(message).toMatch(/magic=[0-9a-f]{1,16}$/);
    }
  });
});
