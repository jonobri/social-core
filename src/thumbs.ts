/**
 * Small JPEG thumbnails of shot cards, for the sets list, the archive and the Posts section,
 * so those pages don't draw a live card (fonts, images, fit pass) per row.
 *
 * `social:shoot` writes one per card it shoots: `<outDir>/<set>/_thumbs/<card>-<format>.jpg`,
 * `THUMB_WIDTH` px wide (twice the 162px list column, for 2x screens), quality 80. They sit
 * in a subfolder so nothing that reads `<outDir>/<set>/<card>-<format>.jpg` (Buffer's
 * `cardFile`) can pick one up. The studio serves them at `<base>/<set>/<card>-<format>.jpg`,
 * reading only from that folder.
 *
 * `imagePath` and `shotImage` do the same for the full-size PNG, `<outDir>/<set>/<card>-<format>.png`,
 * at `<base>/<set>/<card>-<format>.png`: the card viewer's download.
 *
 * A thumbnail is as fresh as the last shoot: edit a card and its thumbnail shows the old
 * version until the set is shot again.
 */
import { existsSync } from "node:fs";
import path from "node:path";

export const THUMB_WIDTH = 324;
export const THUMB_QUALITY = 80;
export const THUMBS_DIR = "_thumbs";

/** A set slug (`_templates` is the gallery): lowercase words joined by `-` (one or more, as some site slugs have) or a single `.`. */
const SET_NAME = /^_?[a-z0-9]+(?:(?:-+|\.)[a-z0-9]+)*$/;
/** `<card>-<format>.jpg`, same alphabet. No `/`, `\`, `..` or leading dot can match. */
const FILE_NAME = /^[a-z0-9]+(?:(?:-+|\.)[a-z0-9]+)*\.jpg$/;
/** `<card>-<format>.png`, the same. */
const IMAGE_NAME = /^[a-z0-9]+(?:(?:-+|\.)[a-z0-9]+)*\.png$/;

export const thumbName = (card: string, format: string) => `${card}-${format}.jpg`;

export interface ThumbsConfig {
  /** Where `social:shoot` writes cards: `<outDir>/<set>/…`. */
  outDir: string;
  /** The studio's URL for thumbnails, without a trailing slash: "/thumbs", "/social-studio/thumbs". */
  base: string;
}

/** A studio's thumbnail paths and URLs. */
export function thumbs({ outDir, base }: ThumbsConfig) {
  /** The folder `social:shoot` writes a set's thumbnails to. */
  const thumbDir = (set: string) => path.join(outDir, set, THUMBS_DIR);

  /** The thumbnail's URL in the studio. */
  const thumbHref = (set: string, card: string, format: string) =>
    `${base}/${set}/${thumbName(card, format)}`;

  /**
   * The file for a `<base>/<set>/<file>` request, or undefined if either name is not one the
   * studio writes. Never a path outside `<outDir>/<set>/_thumbs/`.
   */
  function thumbPath(set: string, file: string): string | undefined {
    if (!SET_NAME.test(set) || !FILE_NAME.test(file)) return undefined;
    const dir = thumbDir(set);
    const full = path.resolve(dir, file);
    return path.dirname(full) === path.resolve(dir) ? full : undefined;
  }

  /** The thumbnail's URL if `social:shoot` has written it, else undefined (draw the card live). */
  function shotThumb(set: string, card: string, format: string): string | undefined {
    const file = thumbPath(set, thumbName(card, format));
    return file && existsSync(file) ? thumbHref(set, card, format) : undefined;
  }

  /** The full-size PNG for a `<base>/<set>/<file>` request, or undefined as `thumbPath`. Never outside `<outDir>/<set>/`. */
  function imagePath(set: string, file: string): string | undefined {
    if (!SET_NAME.test(set) || !IMAGE_NAME.test(file)) return undefined;
    const dir = path.resolve(outDir, set);
    const full = path.resolve(dir, file);
    return path.dirname(full) === dir ? full : undefined;
  }

  /** The full-size PNG's URL if `social:shoot` has written it, else undefined. */
  function shotImage(set: string, card: string, format: string): string | undefined {
    const name = `${card}-${format}.png`;
    const file = imagePath(set, name);
    return file && existsSync(file) ? `${base}/${set}/${name}` : undefined;
  }

  return { thumbDir, thumbHref, thumbPath, shotThumb, imagePath, shotImage };
}
