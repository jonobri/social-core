import path from "node:path";
import { describe, expect, it } from "vitest";
import { cardFile } from "../src/buffer/plan.js";
import { thumbName, thumbs } from "../src/thumbs.js";

const REPO = "/repo";
const { thumbDir, thumbHref, thumbPath, imagePath } = thumbs({
  outDir: path.join(REPO, "social-out"),
  base: "/thumbs",
});

const set = "missing-middle-street-trees";

describe("thumbnails", () => {
  it("live in the set's _thumbs folder, never where Buffer's card files are", () => {
    expect(thumbDir(set)).toBe(path.join(REPO, "social-out", set, "_thumbs"));
    expect(thumbPath(set, thumbName("01-leafy", "feed"))).toBe(
      path.join(REPO, "social-out", set, "_thumbs", "01-leafy-feed.jpg"),
    );
    // Same file name as the Buffer JPEG, one folder down: `social-out/<set>/<cardFile>` never reaches it.
    expect(thumbName("01-leafy", "feed")).toBe(cardFile({ card: "01-leafy", format: "feed" }));
    expect(thumbHref(set, "01-leafy", "banner-linkedin")).toBe(
      `/thumbs/${set}/01-leafy-banner-linkedin.jpg`,
    );
  });

  it("accepts the names the studio writes, the gallery included", () => {
    expect(thumbPath("_templates", "1.1-standard-a-story.jpg")).toBeDefined();
    expect(thumbPath(set, "02-equity-feed.jpg")).toBeDefined();
    // Some site slugs repeat a hyphen where a dash or symbol was dropped.
    expect(
      thumbPath("victorias-housing-statement--a-review", "01-cover--quote-feed.jpg"),
    ).toBeDefined();
  });

  it("refuses any other name, so a request can't leave the folder", () => {
    for (const [s, f] of [
      [set, "../01-leafy-feed.jpg"],
      [set, "..%2F01-leafy-feed.jpg"],
      [set, "../../.env.local"],
      [set, "/etc/passwd"],
      [set, "sub/01-leafy-feed.jpg"],
      [set, "..\\01-leafy-feed.jpg"],
      [set, ".hidden.jpg"],
      [set, "01-leafy-feed.png"],
      [set, "01-leafy-feed.jpg/"],
      [set, "01..leafy.jpg"],
      [set, ""],
      ["..", "01-leafy-feed.jpg"],
      ["../studio", "01-leafy-feed.jpg"],
      [`${set}/_thumbs`, "01-leafy-feed.jpg"],
      ["_check", "x"],
      ["", "01-leafy-feed.jpg"],
    ] as const) {
      expect(thumbPath(s, f), `${s} ${f}`).toBeUndefined();
    }
  });
});

describe("full-size images", () => {
  it("are the set's PNGs, and no other file", () => {
    expect(imagePath(set, "01-leafy-feed.png")).toBe(
      path.join(REPO, "social-out", set, "01-leafy-feed.png"),
    );
    for (const [s, f] of [
      [set, "01-leafy-feed.jpg"],
      [set, "../01-leafy-feed.png"],
      [set, "_thumbs/01-leafy-feed.png"],
      [set, "..\\01-leafy-feed.png"],
      ["..", "01-leafy-feed.png"],
      ["", "01-leafy-feed.png"],
    ] as const) {
      expect(imagePath(s, f), `${s} ${f}`).toBeUndefined();
    }
  });
});
