import { describe, expect, it } from "vitest";
import type { Ledger, SentEntry } from "../src/buffer/types.js";
import {
  formatDate,
  isArchived,
  liveEntries,
  setStatus,
  statusLabel,
  strayPosts,
} from "../src/status.js";

type Spec = Parameters<typeof setStatus>[0];
const specOf = (ids: string[], postedAt?: string) =>
  ({ posts: ids.map((id) => ({ id })), ...(postedAt ? { postedAt } : {}) }) as unknown as Spec;
const spec = specOf(["launch", "quote"]);
const now = new Date("2026-12-10T00:00:00Z");
const at = (dueAt: string, service?: SentEntry["service"]): SentEntry => ({
  id: "b",
  kind: "at",
  at: "2026-12-01T00:00:00Z",
  dueAt,
  ...(service ? { service } : {}),
});
const past = "2026-12-05T20:45:00Z";
const future = "2026-12-12T20:45:00Z";

describe("setStatus", () => {
  it("is new with an empty ledger", () => {
    expect(setStatus(spec, {}, now)).toEqual({ state: "new" });
  });

  it("is drafts while any post is a draft or not sent", () => {
    const draft: Ledger = {
      "launch/ig": { id: "b", kind: "draft", at: past },
      "quote/ig": at(past),
    };
    expect(setStatus(spec, draft, now)).toEqual({ state: "drafts", sent: 2, total: 2 });
    expect(setStatus(spec, { "launch/ig": at(past) }, now)).toEqual({
      state: "drafts",
      sent: 1,
      total: 2,
    });
  });

  it("is scheduled while any post is still to go out, and posted (archived) once the last has", () => {
    const ledger: Ledger = {
      "launch/ig": at("2026-12-07T20:45:00Z"),
      "launch/x": at("2026-12-07T20:45:00Z"),
      "quote/ig": at(future),
    };
    expect(setStatus(spec, ledger, now)).toEqual({
      state: "scheduled",
      next: future,
      last: future,
    });
    const later = setStatus(spec, ledger, new Date("2026-12-13T00:00:00Z"));
    expect(later).toEqual({ state: "posted", postedAt: future });
    expect(isArchived(later)).toBe(true);
  });

  it("waits for a queued post's Buffer time, and holds a queued post with no time in progress", () => {
    const queued = (dueAt?: string): SentEntry => ({
      id: "b",
      kind: "queue",
      at: "2026-12-01T00:00:00Z",
      ...(dueAt ? { dueAt } : {}),
    });
    expect(setStatus(spec, { "launch/ig": queued(), "quote/ig": queued() }, now)).toEqual({
      state: "queued",
    });
    expect(
      setStatus(spec, { "launch/ig": queued(future), "quote/ig": at(past) }, now),
    ).toMatchObject({ state: "scheduled", next: future });
    expect(setStatus(spec, { "launch/ig": queued(past), "quote/ig": at(past) }, now)).toEqual({
      state: "posted",
      postedAt: past,
    });
  });

  it("needs every planned network when the ledger records networks", () => {
    const planned = { launch: ["instagram", "linkedin"], quote: ["linkedin"] };
    const partial: Ledger = {
      "launch/ig": at(past, "instagram"),
      "quote/li": at(past, "linkedin"),
    };
    expect(setStatus(spec, partial, now, planned)).toEqual({ state: "drafts", sent: 1, total: 2 });
    expect(
      setStatus(spec, { ...partial, "launch/li": at(past, "linkedin") }, now, planned),
    ).toEqual({ state: "posted", postedAt: past });
    // An entry from before networks were recorded: any entry counts for that post.
    expect(
      setStatus(spec, { "launch/ig": at(past), "quote/li": at(past, "linkedin") }, now, planned),
    ).toEqual({ state: "posted", postedAt: past });
  });

  it("splits the ledger key on its last slash", () => {
    expect(setStatus(specOf(["a/b"]), { "a/b/ig": at(past) }, now)).toEqual({
      state: "posted",
      postedAt: past,
    });
  });

  it("ignores, and reports, ledger entries for posts the set no longer has", () => {
    expect(setStatus(spec, { "old/ig": at(past) }, now)).toEqual({
      state: "drafts",
      sent: 0,
      total: 2,
    });
    expect(
      strayPosts(spec, { "old/ig": at(past), "old/li": at(past), "launch/ig": at(past) }),
    ).toEqual(["old"]);
  });

  it("never archives a set with no posts from the ledger", () => {
    expect(isArchived(setStatus(specOf([]), { "x/ig": at(past) }, now))).toBe(false);
  });

  it("still counts a post Buffer published and someone deleted afterwards", () => {
    const sentThenGone = {
      ...at(past),
      status: "sent" as const,
      sentAt: past,
      gone: "2026-12-08T00:00:00Z",
    };
    expect(setStatus(spec, { "launch/ig": sentThenGone, "quote/ig": at(past) }, now)).toEqual({
      state: "posted",
      postedAt: past,
    });
  });

  it("ignores entries gone from Buffer: their posts count as not sent", () => {
    const gone = { ...at(past), gone: "2026-12-06T00:00:00Z" };
    expect(setStatus(spec, { "launch/ig": gone, "quote/ig": at(past) }, now)).toEqual({
      state: "drafts",
      sent: 1,
      total: 2,
    });
    expect(setStatus(spec, { "launch/ig": gone, "quote/ig": gone }, now)).toEqual({ state: "new" });
    expect(strayPosts(spec, { "old/ig": gone })).toEqual([]);
  });

  it("goes by Buffer's status when synced: draft wins over kind, sent is out at sentAt", () => {
    const synced = { ...at(future), status: "draft" as const };
    expect(setStatus(spec, { "launch/ig": synced, "quote/ig": at(past) }, now)).toEqual({
      state: "drafts",
      sent: 2,
      total: 2,
    });
    expect(
      setStatus(
        spec,
        { "launch/ig": { ...at(future), status: "needs_approval" as const }, "quote/ig": at(past) },
        now,
      ),
    ).toMatchObject({ state: "drafts" });
    // Sent early (published by hand in Buffer): out at sentAt, though dueAt is still to come.
    const sent: SentEntry = { ...at(future), status: "sent", sentAt: past };
    expect(setStatus(spec, { "launch/ig": sent, "quote/ig": at(past) }, now)).toEqual({
      state: "posted",
      postedAt: past,
    });
    // Sent with no time at all: out when it was synced.
    const sentQueued: SentEntry = {
      id: "b",
      kind: "queue",
      at: "2026-12-01T00:00:00Z",
      status: "sent",
      syncedAt: "2026-12-06T00:00:00Z",
    };
    expect(setStatus(spec, { "launch/ig": sentQueued, "quote/ig": at(past) }, now)).toEqual({
      state: "posted",
      postedAt: "2026-12-06T00:00:00Z",
    });
  });

  it("is failed (never archived) when Buffer reports an error for any post", () => {
    const failed: SentEntry = {
      ...at(past),
      status: "error",
      error: "Instagram rejected the image",
    };
    const status = setStatus(
      spec,
      { "launch/ig": failed, "quote/ig": { id: "b", kind: "draft", at: past } },
      now,
    );
    expect(status).toEqual({ state: "failed" });
    expect(isArchived(status)).toBe(false);
    expect(setStatus(spec, { "launch/ig": failed, "quote/ig": at(past) }, now)).toEqual({
      state: "failed",
    });
    // A failed entry that has since gone from Buffer no longer counts.
    expect(
      setStatus(spec, { "launch/ig": { ...failed, gone: past }, "quote/ig": at(past) }, now),
    ).toMatchObject({ state: "drafts" });
  });

  it("shows a claim as sending for 15 minutes, then as an interrupted send, and never counts it as sent", () => {
    const claim = (minutes: number) => ({
      by: "Ethan",
      at: new Date(now.getTime() - minutes * 60_000).toISOString(),
      token: "t",
    });
    const sending: Ledger = {
      "launch/ig": { service: "instagram", claim: claim(2) },
      "quote/ig": at(past),
    };
    expect(setStatus(spec, sending, now)).toEqual({ state: "sending", by: "Ethan" });
    const stale: Ledger = {
      "launch/ig": { service: "instagram", claim: claim(16) },
      "quote/ig": at(past),
    };
    const interrupted = setStatus(spec, stale, now);
    expect(interrupted).toMatchObject({ state: "interrupted", by: "Ethan" });
    expect(isArchived(interrupted)).toBe(false);
    // The claim is not a post in Buffer: only quote/ig counts.
    expect(liveEntries(stale).map(([key]) => key)).toEqual(["quote/ig"]);
  });

  it("counts an entry being sent again as the post it already records", () => {
    const resend: Ledger = {
      "launch/ig": {
        ...at(past),
        claim: { by: "Jonathan", at: "2026-12-09T23:58:00Z", token: "t" },
      },
      "quote/ig": at(past),
    };
    expect(setStatus(spec, resend, now)).toEqual({ state: "sending", by: "Jonathan" });
    const { claim: _c, ...entry } = resend["launch/ig"] as SentEntry;
    expect(setStatus(spec, { ...resend, "launch/ig": entry }, now)).toEqual({
      state: "posted",
      postedAt: past,
    });
  });

  it("archives from postedAt only when it is an ISO date that has passed", () => {
    expect(setStatus(specOf([], "2025-06-01"), {}, now)).toEqual({
      state: "posted",
      postedAt: "2025-06-01",
    });
    expect(setStatus(specOf(["launch"], "2027-06-01"), {}, now)).toEqual({ state: "new" });
    expect(setStatus(specOf(["launch"], "Dec 4"), {}, now)).toEqual({ state: "new" });
    expect(
      setStatus(specOf(["launch"], "nonsense"), { "launch/ig": at(future) }, now),
    ).toMatchObject({ state: "scheduled" });
  });
});

describe("statusLabel and formatDate", () => {
  it("labels each state in Melbourne time", () => {
    expect(statusLabel({ state: "new" })).toBe("Not sent");
    expect(statusLabel({ state: "drafts", sent: 1, total: 3 })).toBe("1 of 3 posts in Buffer");
    expect(statusLabel({ state: "queued" })).toBe("Queued in Buffer");
    expect(
      statusLabel({
        state: "scheduled",
        next: "2026-12-07T20:45:00Z",
        last: "2026-12-07T20:45:00Z",
      }),
    ).toBe("Scheduled, next 8 Dec");
    expect(statusLabel({ state: "posted", postedAt: "2026-12-07T20:45:00Z" })).toBe(
      "Posted 8 Dec 2026",
    );
    expect(statusLabel({ state: "failed" })).toBe("Failed in Buffer");
    expect(statusLabel({ state: "sending", by: "Ethan" })).toBe("Sending, by Ethan");
    expect(statusLabel({ state: "interrupted", by: "Ethan", at: past })).toBe(
      "Interrupted send, by Ethan",
    );
    expect(statusLabel({ state: "unknown" })).toBe("Ledger not read");
  });

  it("says 'no date' instead of throwing on a bad date", () => {
    expect(formatDate("not a date", { day: "numeric", month: "short" })).toBe("no date");
    expect(statusLabel({ state: "posted", postedAt: "garbage" })).toBe("Posted no date");
  });
});

describe("an ongoing set", () => {
  const now = new Date("2026-12-02T12:00:00Z");
  const out = {
    "launch/li": {
      id: "p1",
      kind: "at" as const,
      service: "linkedin" as const,
      at: "2026-12-01T00:00:00Z",
      dueAt: "2026-12-01T20:45:00Z",
    },
  };

  it("stays out of the archive after its posts go out, until its postedAt has passed", () => {
    const open = { posts: [{ id: "launch" }], ongoing: true };
    expect(setStatus(open, out, now)).toEqual({
      state: "posted",
      postedAt: "2026-12-01T20:45:00Z",
    });
    expect(isArchived(setStatus(open, out, now), open)).toBe(false);
    const finished = { ...open, postedAt: "2026-12-02" };
    expect(isArchived(setStatus(finished, out, now), finished)).toBe(true);
    const later = { ...open, postedAt: "2027-01-01" };
    expect(isArchived(setStatus(later, out, now), later)).toBe(false);
  });

  it("archives a set that isn't ongoing once its posts are out", () => {
    const spec = { posts: [{ id: "launch" }], ongoing: false };
    expect(isArchived(setStatus(spec, out, now), spec)).toBe(true);
  });
});
