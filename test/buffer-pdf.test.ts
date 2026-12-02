import { describe, expect, it } from "vitest";
import { jpegSize, jpegsToPdf } from "../src/buffer/pdf.js";

/** The smallest JPEG-shaped bytes the PDF writer reads: SOI, an APP0 segment, a baseline SOF0 frame header and EOI. */
function fakeJpeg(width: number, height: number, components = 3): Buffer {
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
    0x00, 0x00,
  ]);
  const sof = Buffer.alloc(2 + 8 + components * 3);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(8 + components * 3, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = components;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

describe("jpegSize", () => {
  it("reads the pixel size from the frame header, past other segments", () => {
    expect(jpegSize(fakeJpeg(2160, 2700))).toEqual({ width: 2160, height: 2700, components: 3 });
  });

  it("refuses bytes that are not a JPEG", () => {
    expect(() => jpegSize(Buffer.from("PNG"))).toThrow(/Not a JPEG/);
  });
});

describe("jpegsToPdf", () => {
  const a = fakeJpeg(1080, 1350);
  const b = fakeJpeg(2160, 2700); // a card shot at SCALE=2
  const pdf = jpegsToPdf([
    { jpeg: a, width: 1080, height: 1350 },
    { jpeg: b, width: 1080, height: 1350 },
  ]);
  const text = pdf.toString("latin1");

  it("has one page per JPEG, each the format's size, each image at its own pixel size", () => {
    expect(text.startsWith("%PDF-1.4\n")).toBe(true);
    expect(text).toMatch(/\/Type \/Pages \/Kids \[3 0 R 6 0 R\] \/Count 2/);
    expect(text.match(/\/MediaBox \[0 0 1080 1350\]/g)).toHaveLength(2);
    expect(text).toMatch(/\/Width 1080 \/Height 1350 \/ColorSpace \/DeviceRGB/);
    expect(text).toMatch(/\/Width 2160 \/Height 2700 \/ColorSpace \/DeviceRGB/);
    expect(text.match(/q 1080 0 0 1350 0 0 cm \/Im Do Q/g)).toHaveLength(2);
  });

  it("embeds the JPEG bytes unchanged", () => {
    expect(pdf.includes(a)).toBe(true);
    expect(pdf.includes(b)).toBe(true);
  });

  it("has an xref table whose offsets point at each object", () => {
    const start = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)?.[1]);
    expect(text.slice(start, start + 4)).toBe("xref");
    const offsets = [...text.slice(start).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) =>
      Number(m[1]),
    );
    expect(offsets).toHaveLength(8);
    offsets.forEach((offset, i) =>
      expect(text.slice(offset, offset + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`),
    );
    expect(text).toMatch(/trailer\n<< \/Size 9 \/Root 1 0 R >>/);
  });

  it("refuses a JPEG that is not the format's shape", () => {
    expect(() => jpegsToPdf([{ jpeg: fakeJpeg(1920, 1080), width: 1080, height: 1350 }])).toThrow(
      /not the 1080×1350 format's shape/,
    );
  });
});
