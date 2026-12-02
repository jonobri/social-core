import { describe, expect, it } from "vitest";
import { applyLookups, liveKind, lookUp, mergeEntry, type Lookup } from "../src/buffer/sync.js";
import type { Ledger, LivePost, SentEntry } from "../src/buffer/types.js";

const now = new Date("2026-12-10T00:00:00Z");
const stamp = now.toISOString();
const draft: SentEntry = {
  id: "p1",
  kind: "draft",
  service: "instagram",
  at: "2026-12-01T00:00:00Z",
};
const live = (over: Partial<LivePost> = {}): LivePost => ({
  id: "p1",
  status: "draft",
  dueAt: null,
  sentAt: null,
  shareMode: "addToQueue",
  error: null,
  ...over,
});

describe("liveKind", () => {
  it("is draft for drafts and posts awaiting approval, else queue or at by share mode", () => {
    expect(liveKind(live({ status: "draft", shareMode: "customScheduled" }))).toBe("draft");
    expect(liveKind(live({ status: "needs_approval" }))).toBe("draft");
    expect(liveKind(live({ status: "scheduled", shareMode: "addToQueue" }))).toBe("queue");
    expect(liveKind(live({ status: "scheduled", shareMode: "shareNext" }))).toBe("queue");
    expect(liveKind(live({ status: "sent", shareMode: "customScheduled" }))).toBe("at");
    expect(liveKind(live({ status: "sent", shareMode: "shareNow" }))).toBe("at");
  });
});

describe("mergeEntry", () => {
  it("records a draft scheduled in Buffer: kind, status and time, stamped syncedAt", () => {
    const { entry, changes } = mergeEntry(
      draft,
      live({
        status: "scheduled",
        shareMode: "customScheduled",
        dueAt: "2026-12-14T20:45:00.000Z",
      }),
      now,
    );
    expect(entry).toEqual({
      ...draft,
      kind: "at",
      status: "scheduled",
      dueAt: "2026-12-14T20:45:00.000Z",
      syncedAt: stamp,
    });
    expect(changes).toEqual([
      { field: "kind", from: "draft", to: "at" },
      { field: "status", to: "scheduled" },
      { field: "dueAt", to: "2026-12-14T20:45:00.000Z" },
    ]);
  });

  it("changes nothing, not even syncedAt, when the entry already matches", () => {
    const synced: SentEntry = {
      ...draft,
      kind: "at",
      status: "scheduled",
      dueAt: "2026-12-15T07:45:00+11:00",
      syncedAt: "2026-12-02T00:00:00Z",
    };
    // Same instant, Buffer's spelling: the ledger keeps its own.
    const result = mergeEntry(
      synced,
      live({
        status: "scheduled",
        shareMode: "customScheduled",
        dueAt: "2026-12-14T20:45:00.000Z",
      }),
      now,
    );
    expect(result.changes).toEqual([]);
    expect(result.entry).toBe(synced);
  });

  it("records sentAt and Buffer's error message, and drops them when Buffer no longer has them", () => {
    const sent = mergeEntry(
      draft,
      live({
        status: "sent",
        shareMode: "customScheduled",
        dueAt: "2026-12-05T20:45:00Z",
        sentAt: "2026-12-05T20:45:12Z",
      }),
      now,
    );
    expect(sent.entry).toMatchObject({ status: "sent", sentAt: "2026-12-05T20:45:12Z" });
    const failed = mergeEntry(
      draft,
      live({
        status: "error",
        shareMode: "customScheduled",
        dueAt: "2026-12-05T20:45:00Z",
        error: { message: "Image too large" },
      }),
      now,
    );
    expect(failed.entry).toMatchObject({ status: "error", error: "Image too large" });
    expect(mergeEntry(draft, live({ status: "error", error: null }), now).entry.error).toBe(
      "no message from Buffer",
    );
    // Retried in Buffer and back to a draft: the error and the time go.
    const back = mergeEntry(failed.entry, live({ status: "draft" }), now);
    expect(back.entry).not.toHaveProperty("error");
    expect(back.entry).not.toHaveProperty("dueAt");
    expect(back.changes.map((c) => c.field)).toEqual(["kind", "status", "dueAt", "error"]);
  });

  it("marks a post Buffer no longer has as gone, keeping the entry, and only once", () => {
    const gone = mergeEntry(draft, null, now);
    expect(gone.entry).toEqual({ ...draft, gone: stamp, syncedAt: stamp });
    expect(gone.changes).toEqual([{ field: "gone", to: stamp }]);
    expect(mergeEntry(gone.entry, null, new Date("2026-12-11T00:00:00Z")).changes).toEqual([]);
  });
});

/** Both halves, as `social:buffer sync` runs them when nothing writes in between. */
const syncLedger = async (ledger: Ledger, lookup: Lookup, at: Date) =>
  applyLookups(ledger, await lookUp(ledger, lookup), at);

describe("sync", () => {
  it("merges every entry, skips gone ones, keeps failures as they were, and leaves the input alone", async () => {
    const ledger: Ledger = {
      "launch/ig": draft,
      "launch/li": { ...draft, id: "p2", service: "linkedin", status: "draft" },
      "quote/ig": { ...draft, id: "p3" },
      "quote/x": { ...draft, id: "p4", gone: "2026-12-05T00:00:00Z" },
      "old/ig": { ...draft, id: "p5" },
    };
    const before = structuredClone(ledger);
    const asked: string[] = [];
    const lookup: Lookup = async (id) => {
      asked.push(id);
      if (id === "p1")
        return live({
          id,
          status: "scheduled",
          shareMode: "addToQueue",
          dueAt: "2026-12-14T20:45:00Z",
        });
      if (id === "p2") return live({ id });
      if (id === "p3") return null;
      throw new Error("Buffer 500: no data");
    };
    const result = await syncLedger(ledger, lookup, now);
    expect(asked).toEqual(["p1", "p2", "p3", "p5"]);
    expect(result.changed.map((c) => c.key)).toEqual(["launch/ig", "quote/ig"]);
    expect(result.unchanged).toEqual(["launch/li"]);
    expect(result.skipped).toEqual(["quote/x"]);
    expect(result.failures).toEqual([{ key: "old/ig", message: "Buffer 500: no data" }]);
    expect(result.ledger["launch/ig"]).toMatchObject({
      kind: "queue",
      status: "scheduled",
      dueAt: "2026-12-14T20:45:00Z",
    });
    expect(result.ledger["quote/ig"]).toMatchObject({ gone: stamp });
    expect(result.ledger["old/ig"]).toBe(ledger["old/ig"]);
    expect(ledger).toEqual(before);
  });

  it("reports no changes for a ledger already in step", async () => {
    const ledger: Ledger = { "launch/li": { ...draft, status: "draft" as const } };
    const result = await syncLedger(ledger, async () => live(), now);
    expect(result.changed).toEqual([]);
    expect(result.ledger).toEqual(ledger);
  });

  it("never looks up a claim, and leaves an entry sent again between the lookup and the write alone", async () => {
    const claim = { by: "Ethan", at: "2026-12-09T23:55:00Z", token: "t1" };
    const ledger: Ledger = { "launch/ig": draft, "quote/ig": { service: "instagram", claim } };
    const asked: string[] = [];
    const lookups = await lookUp(ledger, async (id) => {
      asked.push(id);
      return live({ id, status: "scheduled", dueAt: "2026-12-14T20:45:00Z" });
    });
    expect(asked).toEqual(["p1"]);
    // Meanwhile someone sends launch/ig again: a new Buffer post.
    const now2: Ledger = { ...ledger, "launch/ig": { ...draft, id: "p9" } };
    const result = applyLookups(now2, lookups, now);
    expect(result.claimed).toEqual(["quote/ig"]);
    expect(result.changed).toEqual([]);
    expect(result.failures.map((f) => f.key)).toEqual(["launch/ig"]);
    expect(result.ledger["launch/ig"]).toBe(now2["launch/ig"]);
  });

  it("keeps a time schedule wrote after the lookup, but still merges into an entry someone has only claimed", async () => {
    const ledger: Ledger = { "launch/ig": draft, "quote/ig": { ...draft, id: "p2" } };
    const lookups = await lookUp(ledger, async (id) => live({ id, status: "draft", dueAt: null }));
    const scheduled = { ...draft, kind: "at" as const, dueAt: "2026-12-02T20:45:00Z" };
    const claim = { by: "Ethan", at: "2026-12-09T23:55:00Z", token: "t1" };
    const later: Ledger = { "launch/ig": scheduled, "quote/ig": { ...draft, id: "p2", claim } };
    const result = applyLookups(later, lookups, now);
    expect(result.ledger["launch/ig"]).toBe(scheduled);
    expect(result.failures.map((f) => f.key)).toEqual(["launch/ig"]);
    expect(result.ledger["quote/ig"]).toMatchObject({ id: "p2", status: "draft", claim });
  });
});
