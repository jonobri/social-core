/**
 * A PDF with one JPEG per page, for LinkedIn's swipeable document posts. PDF embeds JPEG
 * data as it is (`/DCTDecode`), so this needs no library.
 *
 * Each page's size is the card's format size (`src/social/formats.ts`, CSS px used as PDF
 * points); the image's own pixel size is read from the JPEG, so a card shot at `SCALE=2`
 * still fills its page.
 */

export interface PdfPage {
  jpeg: Buffer;
  /** Page size in points: the format's width and height. */
  width: number;
  height: number;
}

/** A baseline or progressive JPEG's pixel size and colour components, from its SOF marker. */
export function jpegSize(jpeg: Buffer): { width: number; height: number; components: number } {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error("Not a JPEG (no SOI marker).");
  let i = 2;
  while (i + 4 <= jpeg.length) {
    if (jpeg[i] !== 0xff) throw new Error(`Bad JPEG marker at byte ${i}.`);
    const marker = jpeg[i + 1]!;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    const length = jpeg.readUInt16BE(i + 2);
    // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return {
        height: jpeg.readUInt16BE(i + 5),
        width: jpeg.readUInt16BE(i + 7),
        components: jpeg[i + 9]!,
      };
    }
    i += 2 + length;
  }
  throw new Error("JPEG has no frame header (SOF).");
}

export function jpegsToPdf(pages: PdfPage[]): Buffer {
  const chunks: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  const write = (part: string | Buffer) => {
    const bytes = typeof part === "string" ? Buffer.from(part, "latin1") : part;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (id: number, body: () => void) => {
    offsets[id] = length;
    write(`${id} 0 obj\n`);
    body();
    write("\nendobj\n");
  };
  const stream = (dict: string, data: Buffer) => {
    write(`<< ${dict} /Length ${data.length} >>\nstream\n`);
    write(data);
    write("\nendstream");
  };
  // 1 catalog, 2 page tree, then page, contents and image for each slide.
  const first = (i: number) => 3 + i * 3;
  const kids = pages.map((_, i) => `${first(i)} 0 R`).join(" ");
  write("%PDF-1.4\n");
  object(1, () => write("<< /Type /Catalog /Pages 2 0 R >>"));
  object(2, () => write(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`));
  pages.forEach(({ jpeg, width, height }, i) => {
    const id = first(i);
    const image = jpegSize(jpeg);
    if (Math.abs(image.width / image.height - width / height) > 0.01) {
      throw new Error(
        `Page ${i + 1}: the JPEG is ${image.width}×${image.height}, which is not the ${width}×${height} format's shape.`,
      );
    }
    const colour =
      image.components === 1
        ? "/DeviceGray"
        : image.components === 4
          ? "/DeviceCMYK"
          : "/DeviceRGB";
    object(id, () =>
      write(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${id + 1} 0 R /Resources << /XObject << /Im ${id + 2} 0 R >> >> >>`,
      ),
    );
    object(id + 1, () => stream("", Buffer.from(`q ${width} 0 0 ${height} 0 0 cm /Im Do Q`)));
    object(id + 2, () =>
      stream(
        `/Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace ${colour} /BitsPerComponent 8 /Filter /DCTDecode`,
        jpeg,
      ),
    );
  });
  const xref = length;
  const count = 3 + pages.length * 3;
  write(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let id = 1; id < count; id++) write(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  write(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(chunks);
}
