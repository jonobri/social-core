import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { blobLedgerStore } from "../src/buffer/ledger.js";
import type { Ledger } from "../src/buffer/types.js";
import { createLedgerReader } from "../src/ledger-read.js";
import { setStatus } from "../src/status.js";
import { fakeBlob } from "./fixtures/fake-blob.js";

const SLUG = "homes-near-trains";
const sent: Ledger = {
  "launch/ig": { id: "p1", kind: "draft", service: "instagram", at: "2026-12-01T00:00:00Z" },
};
const spec = { posts: [{ id: "launch" }] };
const now = new Date("2026-12-10T00:00:00Z");

function setup(opts: { token?: boolean; refuse?: string } = {}) {
  const blob = fakeBlob();
  const dir = mkdtempSync(path.join(tmpdir(), "ym-ledger-read-"));
  let clock = now.getTime();
  const reader = createLedgerReader({
    store: () => {
      if (opts.refuse) throw new Error(opts.refuse);
      return opts.token === false ? undefined : blobLedgerStore("test-token", { blob: blob.api });
    },
    noStore: "there is no SOCIAL_LEDGER_BLOB_TOKEN in .env.local or the environment",
    snapshotDir: path.join(dir, "_ledger"),
    legacyFile: (slug) => path.join(dir, `${slug}.buffer.json`),
    now: () => clock,
  });
  return { blob, dir, reader, tick: (ms: number) => (clock += ms) };
}

describe("the studio's ledger reads", () => {
  it("reads each ledger from the store at most once in 30 seconds, sharing a read under way", async () => {
    const { blob, reader, tick } = setup();
    blob.plant(`ledger/${SLUG}.json`, sent);
    const [a, b] = await Promise.all([reader.get(SLUG), reader.get(SLUG)]);
    await reader.get(SLUG);
    expect(blob.stats.gets).toBe(1);
    expect(a).toEqual({ source: "store", ledger: sent, readAt: now.toISOString() });
    expect(b).toBe(a);
    tick(31_000);
    await reader.get(SLUG);
    expect(blob.stats.gets).toBe(2);
  });

  it("falls back on the copy saved at the last good read when the store can't be reached, and says why", async () => {
    const { blob, reader, tick } = setup();
    blob.plant(`ledger/${SLUG}.json`, sent);
    await reader.get(SLUG);
    blob.hooks.down = true;
    tick(31_000);
    const view = await reader.get(SLUG);
    expect(view).toMatchObject({ source: "snapshot", ledger: sent, readAt: now.toISOString() });
    expect(view.source === "snapshot" && view.why).toContain("couldn't read the ledger");
    // The set still shows what the copy says.
    expect("ledger" in view && setStatus(spec, view.ledger, now)).toEqual({
      state: "drafts",
      sent: 1,
      total: 1,
    });
  });

  it("with no token and no saved copy, never shows a set as unsent", async () => {
    const { blob, reader } = setup({ token: false });
    const view = await reader.get(SLUG);
    expect(view).toEqual({
      source: "none",
      why: "there is no SOCIAL_LEDGER_BLOB_TOKEN in .env.local or the environment",
    });
    expect(blob.stats.gets).toBe(0);
  });

  it("never reads with a token it can't use, and falls back on the saved copy with the reason", async () => {
    const opts: { refuse?: string } = {};
    const { blob, reader, tick } = setup(opts);
    blob.plant(`ledger/${SLUG}.json`, sent);
    await reader.get(SLUG);
    opts.refuse = "SOCIAL_LEDGER_BLOB_TOKEN isn't the token of the ym-social-ledger store";
    tick(31_000);
    expect(await reader.get(SLUG)).toMatchObject({
      source: "snapshot",
      ledger: sent,
      why: opts.refuse,
    });
    expect(blob.stats.gets).toBe(1);
  });

  it("uses a legacy ledger file not yet imported", async () => {
    const { dir, reader } = setup({ token: false });
    writeFileSync(path.join(dir, `${SLUG}.buffer.json`), JSON.stringify(sent));
    const view = await reader.get(SLUG);
    expect(view).toMatchObject({ source: "legacy", ledger: sent });
  });
});
