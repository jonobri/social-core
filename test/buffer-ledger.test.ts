import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  dropClaim,
  finishClaim,
  releaseStale,
  takeClaim,
  type ClaimOutcome,
} from "../src/buffer/claims.js";
import {
  blobLedgerStore,
  importLegacy,
  LedgerConflict,
  updateLedger,
  type LedgerStore,
} from "../src/buffer/ledger.js";
import type { Claim, Ledger, SentEntry } from "../src/buffer/types.js";
import { inBuffer } from "../src/status.js";
import { fakeBlob } from "./fixtures/fake-blob.js";

const SLUG = "homes-near-trains";
const sent = (id: string, over: Partial<SentEntry> = {}): SentEntry => ({
  id,
  kind: "draft",
  service: "instagram",
  at: "2026-12-01T00:00:00Z",
  ...over,
});
const setup = () => {
  const blob = fakeBlob();
  return {
    blob,
    store: blobLedgerStore("test-token", {
      blob: blob.api,
      tokenHelp: {
        name: "SOCIAL_LEDGER_BLOB_TOKEN",
        help: "In Vercel, Storage, ym-social-ledger, copy the token.",
      },
    }),
  };
};

describe("the Blob ledger store", () => {
  it("reads a missing ledger as empty, creates it, and reads back what it wrote with its ETag", async () => {
    const { blob, store } = setup();
    expect(await store.read(SLUG)).toEqual({ ledger: {}, etag: undefined });
    const ledger: Ledger = { "launch/ig": sent("p1") };
    const etag = await store.write(SLUG, ledger, undefined);
    expect(await store.read(SLUG)).toEqual({ ledger, etag });
    expect(blob.files.get(`ledger/${SLUG}.json`)?.contentType).toBe("application/json");
  });

  it("sees another person's write on the next read, past the CDN cache", async () => {
    const { blob, store } = setup();
    await store.write(SLUG, { "launch/ig": sent("p1") }, undefined);
    await store.read(SLUG);
    blob.plant(`ledger/${SLUG}.json`, {
      "launch/ig": sent("p1"),
      "launch/x": sent("p2", { service: "twitter" }),
    });
    expect(Object.keys((await store.read(SLUG)).ledger)).toEqual(["launch/ig", "launch/x"]);
  });

  it("refuses a write whose ETag is out of date, and a first write when a ledger exists, as a conflict", async () => {
    const { blob, store } = setup();
    const first = await store.write(SLUG, { "launch/ig": sent("p1") }, undefined);
    await store.write(SLUG, { "launch/ig": sent("p1"), "quote/ig": sent("p2") }, first);
    await expect(store.write(SLUG, {}, first)).rejects.toBeInstanceOf(LedgerConflict);
    await expect(store.write(SLUG, {}, undefined)).rejects.toBeInstanceOf(LedgerConflict);
    expect(Object.keys((await store.read(SLUG)).ledger)).toEqual(["launch/ig", "quote/ig"]);
    blob.hooks.down = true;
    await expect(store.write(SLUG, {}, first)).rejects.toThrow("not available");
  });

  it("refuses to hand out a ledger with no ETag, since the SDK would turn its write into a blind overwrite", async () => {
    const { blob, store } = setup();
    await store.write(SLUG, { "launch/ig": sent("p1") }, undefined);
    blob.hooks.noEtag = true;
    await expect(store.read(SLUG)).rejects.toThrow("without an ETag");
    await expect(
      updateLedger(store, SLUG, (l) => ((l["launch/x"] = sent("p2")), true)),
    ).rejects.toThrow("without an ETag");
    expect(blob.stats.puts).toBe(1);
  });

  it("gives up on a call Blob never answers, aborting it so the SDK stops retrying", async () => {
    const blob = fakeBlob();
    const store = blobLedgerStore("test-token", { blob: blob.api, timeoutMs: 20 });
    blob.hooks.hang = true;
    await expect(store.read(SLUG)).rejects.toThrow("no answer within");
    await expect(store.write(SLUG, {}, undefined)).rejects.toThrow("couldn't write the ledger");
    await expect(store.list()).rejects.toThrow("couldn't list the ledgers");
  });

  it("names the token in a Blob failure, and says how to fix it when the token is refused", async () => {
    const { blob, store } = setup();
    blob.hooks.down = true;
    const outage = await store.read(SLUG).catch((e: Error) => e.message);
    expect(outage).toContain("SOCIAL_LEDGER_BLOB_TOKEN");
    expect(outage).not.toContain("looks wrong");
    blob.hooks.down = false;
    blob.hooks.denied = true;
    const denied = await store.list().catch((e: Error) => e.message);
    expect(denied).toMatch(/SOCIAL_LEDGER_BLOB_TOKEN looks wrong or revoked.*ym-social-ledger/);
    expect(denied).not.toContain("test-token");
  });

  it("lists every set with a ledger, across pages, and nothing else", async () => {
    const { blob, store } = setup();
    for (const slug of ["c-set", "a-set", "b-set"]) blob.plant(`ledger/${slug}.json`, {});
    blob.plant("social/a-set/01-cover-feed.jpg", {});
    expect(await store.list()).toEqual(["a-set", "b-set", "c-set"]);
  });
});

describe("updateLedger", () => {
  it("merges a change with one another writer made between its read and its write", async () => {
    const { blob, store } = setup();
    await store.write(SLUG, { "launch/ig": sent("p1") }, undefined);
    let interrupted = false;
    blob.hooks.beforePut = async (pathname) => {
      if (interrupted) return;
      interrupted = true;
      blob.plant(pathname, {
        "launch/ig": sent("p1"),
        "launch/x": sent("p2", { service: "twitter" }),
      });
    };
    await updateLedger(store, SLUG, (l) => {
      l["quote/ig"] = sent("p3");
      return true;
    });
    expect(blob.stats.preconditionFailures).toBe(1);
    expect(Object.keys((await store.read(SLUG)).ledger).sort()).toEqual([
      "launch/ig",
      "launch/x",
      "quote/ig",
    ]);
  });

  it("writes nothing when the change changes nothing, and gives up on a ledger that keeps changing", async () => {
    const { blob, store } = setup();
    await updateLedger(store, SLUG, () => false);
    expect(blob.stats.puts).toBe(0);
    await store.write(SLUG, {}, undefined);
    blob.hooks.beforePut = (pathname) => void blob.plant(pathname, {});
    await expect(updateLedger(store, SLUG, (l) => ((l.x = sent("p1")), true), 3)).rejects.toThrow(
      "kept changing under this write (3 tries)",
    );
  });
});

describe("claims", () => {
  const claim = (by: string, at: string, token = by): Claim => ({ by, at, token });
  const now = new Date("2026-12-10T00:00:00Z");
  const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();

  /** What `send` does before calling Buffer: claim the job in one conditional write. */
  async function tryClaim(
    store: LedgerStore,
    key: string,
    c: Claim,
    again = false,
  ): Promise<ClaimOutcome> {
    let outcome: ClaimOutcome | undefined;
    await updateLedger(store, SLUG, (l) => {
      outcome = takeClaim(l, key, "instagram", c, now, again);
      return outcome.kind === "claimed";
    });
    return outcome!;
  }

  it("lets exactly one of two people sending the same job at once claim it", async () => {
    const { blob, store } = setup();
    const outcomes = await Promise.all([
      tryClaim(store, "launch/ig", claim("Jonathan", minutesAgo(0))),
      tryClaim(store, "launch/ig", claim("Ethan", minutesAgo(0))),
    ]);
    // Both read an empty ledger and tried to write: a real race, settled by the create-only write.
    expect(blob.stats.puts).toBe(2);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(["busy", "claimed"]);
    const ledger = (await store.read(SLUG)).ledger;
    const winner = outcomes[0]!.kind === "claimed" ? "Jonathan" : "Ethan";
    expect(ledger["launch/ig"]?.claim?.by).toBe(winner);
    expect(outcomes.find((o) => o.kind === "busy")).toMatchObject({ claim: { by: winner } });
  });

  it("knows its own claim when a write landed but reported a failure", async () => {
    const { blob, store } = setup();
    blob.hooks.lostResponse = true;
    expect(await tryClaim(store, "launch/ig", claim("Ethan", minutesAgo(0)))).toEqual({
      kind: "mine",
    });
    expect((await store.read(SLUG)).ledger["launch/ig"]?.claim?.by).toBe("Ethan");
  });

  it("skips a job already in Buffer unless sent again, and claims one deleted in Buffer", async () => {
    const { store } = setup();
    await store.write(
      SLUG,
      { "launch/ig": sent("p1"), "quote/ig": sent("p2", { gone: minutesAgo(60) }) },
      undefined,
    );
    expect(await tryClaim(store, "launch/ig", claim("Ethan", minutesAgo(0)))).toEqual({
      kind: "sent",
    });
    expect(await tryClaim(store, "quote/ig", claim("Ethan", minutesAgo(0)))).toEqual({
      kind: "claimed",
    });
    expect(await tryClaim(store, "launch/ig", claim("Jonathan", minutesAgo(0)), true)).toEqual({
      kind: "claimed",
    });
    // A send again keeps the earlier entry under its claim, so the post still counts.
    expect(inBuffer((await store.read(SLUG)).ledger["launch/ig"])).toBe(true);
  });

  it("turns the claim into the sent entry when Buffer accepts, and removes it when Buffer refuses", () => {
    const ledger: Ledger = {
      "launch/ig": { service: "instagram", claim: claim("Ethan", minutesAgo(1), "t1") },
      "quote/ig": {
        ...sent("p2", { gone: minutesAgo(60) }),
        claim: claim("Ethan", minutesAgo(1), "t2"),
      },
    };
    expect(finishClaim(ledger, "launch/ig", "t1", sent("p9"))).toBe("mine");
    expect(ledger["launch/ig"]).toEqual(sent("p9"));
    expect(dropClaim(ledger, "quote/ig", "other-token")).toBe(false);
    expect(dropClaim(ledger, "quote/ig", "t2")).toBe(true);
    expect(ledger["quote/ig"]).toEqual(sent("p2", { gone: minutesAgo(60) }));
    const fresh: Ledger = {
      "launch/x": { service: "twitter", claim: claim("Ethan", minutesAgo(1), "t3") },
    };
    dropClaim(fresh, "launch/x", "t3");
    expect(fresh).toEqual({});
  });

  it("never records a late post over another send that now holds the job", () => {
    // Jonathan's claim went stale and was released; Ethan sent the post again (E), or is sending it now.
    const ledger: Ledger = {
      "launch/ig": sent("E"),
      "launch/x": { service: "twitter", claim: claim("Ethan", minutesAgo(1), "ethan") },
      "quote/ig": sent("J"),
    };
    expect(finishClaim(ledger, "launch/ig", "jonathan", sent("J"))).toBe("conflict");
    expect(finishClaim(ledger, "launch/x", "jonathan", sent("J2", { service: "twitter" }))).toBe(
      "conflict",
    );
    expect(ledger["launch/ig"]).toEqual(sent("E"));
    expect(ledger["launch/x"]?.claim?.by).toBe("Ethan");
    // The same post recorded already (a write that landed, then reported an error): nothing to do.
    expect(finishClaim(ledger, "quote/ig", "jonathan", sent("J"))).toBe("recorded");
    // Released, and nothing else there: the post is in Buffer, so it is recorded.
    expect(finishClaim(ledger, "quote/x", "jonathan", sent("J3", { service: "twitter" }))).toBe(
      "released",
    );
    expect(ledger["quote/x"]).toEqual(sent("J3", { service: "twitter" }));
  });

  it("refuses a job whose claim is older than 15 minutes, and release clears only such claims", async () => {
    const { store } = setup();
    const ledger: Ledger = {
      "launch/ig": { service: "instagram", claim: claim("Ethan", minutesAgo(16)) },
      "launch/x": { service: "twitter", claim: claim("Jonathan", minutesAgo(5)) },
      "quote/ig": { ...sent("p2"), claim: claim("Ethan", minutesAgo(40)) },
      "quote/x": sent("p3", { service: "twitter" }),
    };
    await store.write(SLUG, ledger, undefined);
    expect(await tryClaim(store, "launch/ig", claim("Jonathan", minutesAgo(0)))).toMatchObject({
      kind: "interrupted",
      claim: { by: "Ethan" },
    });
    expect(await tryClaim(store, "launch/x", claim("Ethan", minutesAgo(0)))).toMatchObject({
      kind: "busy",
      claim: { by: "Jonathan" },
    });

    const after = await updateLedger(
      store,
      SLUG,
      (l) => releaseStale(l, () => true, now).released.length > 0,
    );
    expect(after["launch/ig"]).toBeUndefined();
    expect(after["launch/x"]?.claim?.by).toBe("Jonathan");
    expect(after["quote/ig"]).toEqual(sent("p2"));
    expect(after["quote/x"]).toEqual(ledger["quote/x"]);
    expect(await tryClaim(store, "launch/ig", claim("Jonathan", minutesAgo(0)))).toEqual({
      kind: "claimed",
    });
  });

  it("releases only the post and network named", () => {
    const ledger: Ledger = {
      "launch/ig": { service: "instagram", claim: claim("Ethan", minutesAgo(30)) },
      "launch/x": { service: "twitter", claim: claim("Ethan", minutesAgo(30)) },
      "quote/ig": { service: "instagram", claim: claim("Ethan", minutesAgo(30)) },
    };
    const result = releaseStale(
      ledger,
      (k) => k.startsWith("launch/") && ledger[k]?.service === "twitter",
      now,
    );
    expect(result.released.map((r) => r.key)).toEqual(["launch/x"]);
    expect(Object.keys(ledger)).toEqual(["launch/ig", "quote/ig"]);
  });
});

describe("importing a legacy ledger file", () => {
  const legacyFile = (value: Ledger) => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "ym-ledger-")), `${SLUG}.buffer.json`);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };

  it("copies it into the store create-only and renames it", async () => {
    const { store } = setup();
    const file = legacyFile({ "launch/ig": sent("p1") });
    expect(await importLegacy(store, SLUG, file)).toEqual({
      outcome: "created",
      added: ["launch/ig"],
      kept: [],
      renamed: `${file}.imported`,
    });
    expect(existsSync(file)).toBe(false);
    expect((await store.read(SLUG)).ledger).toEqual({ "launch/ig": sent("p1") });
  });

  it("only renames the file when the store already holds exactly its entries (an import whose reply was lost)", async () => {
    const { blob, store } = setup();
    await store.write(SLUG, { "launch/ig": sent("p1") }, undefined);
    const file = legacyFile({ "launch/ig": sent("p1") });
    expect((await importLegacy(store, SLUG, file)).outcome).toBe("same");
    expect(existsSync(file)).toBe(false);
    expect(blob.stats.puts).toBe(2);
  });

  it("changes nothing when the store differs, unless asked to merge; a merge adds the file's missing entries and keeps the store's", async () => {
    const { store } = setup();
    await store.write(SLUG, { "launch/ig": sent("p1") }, undefined);
    const file = legacyFile({
      "launch/ig": sent("p0"),
      "launch/x": sent("p2", { service: "twitter" }),
    });
    await expect(importLegacy(store, SLUG, file)).rejects.toThrow(
      /1 entry only in .*, 1 that differ.*--merge/,
    );
    expect(existsSync(file)).toBe(true);
    expect((await store.read(SLUG)).ledger).toEqual({ "launch/ig": sent("p1") });

    expect(await importLegacy(store, SLUG, file, { merge: true })).toMatchObject({
      outcome: "merged",
      added: ["launch/x"],
      kept: ["launch/ig"],
    });
    expect(existsSync(file)).toBe(false);
    expect((await store.read(SLUG)).ledger).toEqual({
      "launch/ig": sent("p1"),
      "launch/x": sent("p2", { service: "twitter" }),
    });
  });
});
