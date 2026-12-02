/**
 * `social:buffer sync`: bring a set's ledger (the shared store, `ledger.ts`) into step with
 * Buffer, read-only. For each entry it reads the post from Buffer and records Buffer's
 * status, time (`dueAt`), `sentAt`, error message and the delivery `kind` that status and
 * share mode imply. A post Buffer no longer has is marked `gone`, never removed. Nothing in
 * Buffer changes.
 *
 * It runs in two halves, so the slow part happens outside the ledger write: `lookUp` asks
 * Buffer about every entry, then `applyLookups` merges the answers into the ledger as it is
 * at write time (inside `updateLedger`, which may re-apply it after a conflict). An entry
 * that changed between the two (sent again, so a new Buffer id; or given a time by
 * `schedule` or edited by `update`) is left alone and reported, so a stale answer never
 * overwrites a newer write. A claim landing on an entry meanwhile doesn't count as a change.
 * Claims (`claims.ts`) have no Buffer post and are not looked up.
 *
 * The network call is injected (`lookup`), so the merge is pure and testable.
 */
import { isSent, type Delivery, type Ledger, type LivePost, type SentEntry } from "./types.js";

/** A post as Buffer has it now, or null when Buffer has no such post. Throws on any other failure. */
export type Lookup = (id: string) => Promise<LivePost | null>;

export type SyncField = "kind" | "status" | "dueAt" | "sentAt" | "error" | "gone";

export interface FieldChange {
  field: SyncField;
  from?: string;
  to?: string;
}

export interface EntryChange {
  key: string;
  entry: SentEntry;
  changes: FieldChange[];
}

export interface SyncResult {
  /** The ledger with every change applied; the input is not modified. */
  ledger: Ledger;
  /** Entries that changed, in ledger order. */
  changed: EntryChange[];
  /** Entries Buffer couldn't be asked about (network, bad id), or that changed in the ledger while sync ran; left as they were. */
  failures: { key: string; message: string }[];
  /** Entries already marked `gone`: not looked up again. */
  skipped: string[];
  /** Jobs someone is sending (a claim with no Buffer post yet): nothing to look up. */
  claimed: string[];
  /** Entries read from Buffer that already matched. */
  unchanged: string[];
}

/** The delivery a live post implies: drafts (and posts awaiting approval) never publish by themselves. */
export function liveKind(post: Pick<LivePost, "status" | "shareMode">): Delivery["kind"] {
  if (post.status === "draft" || post.status === "needs_approval") return "draft";
  return post.shareMode === "addToQueue" || post.shareMode === "shareNext" ? "queue" : "at";
}

/** Keep the ledger's spelling of a time when Buffer's names the same instant. */
const sameTime = (a: string | undefined, b: string | undefined) =>
  a === b || (a !== undefined && b !== undefined && Date.parse(a) === Date.parse(b));

/** One entry merged with what Buffer has now (`live`, or null when the post is gone). */
export function mergeEntry(
  entry: SentEntry,
  live: LivePost | null,
  now: Date,
): { entry: SentEntry; changes: FieldChange[] } {
  const stamp = now.toISOString();
  if (!live) {
    if (entry.gone) return { entry, changes: [] };
    return {
      entry: { ...entry, gone: stamp, syncedAt: stamp },
      changes: [{ field: "gone", to: stamp }],
    };
  }
  const want: Pick<SentEntry, SyncField> = {
    kind: liveKind(live),
    status: live.status,
    dueAt: live.dueAt ?? undefined,
    sentAt: live.sentAt ?? undefined,
    error: live.status === "error" ? (live.error?.message ?? "no message from Buffer") : undefined,
    gone: undefined,
  };
  const next: SentEntry = { ...entry };
  const changes: FieldChange[] = [];
  for (const field of ["kind", "status", "dueAt", "sentAt", "error", "gone"] as const) {
    const from = entry[field];
    const to = want[field];
    if (field === "dueAt" || field === "sentAt" ? sameTime(from, to) : from === to) continue;
    changes.push({
      field,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
    });
    if (to === undefined) delete next[field];
    else (next as Record<SyncField, string>)[field] = to;
  }
  if (!changes.length) return { entry, changes };
  next.syncedAt = stamp;
  return { entry: next, changes };
}

/**
 * What Buffer said about each entry: the Buffer id asked about, the entry's fields as they
 * were when it was asked (`entryPrint`), and the post (null: Buffer has no such post).
 */
export interface Lookups {
  found: Map<string, { id: string; print: string; live: LivePost | null }>;
  failures: { key: string; message: string }[];
  skipped: string[];
  claimed: string[];
}

/** The fields of an entry that `send`, `update`, `schedule` and `sync` write, as one string. Its claim is left out. */
export const entryPrint = (entry: SentEntry) =>
  JSON.stringify([
    entry.id,
    entry.kind,
    entry.at,
    entry.dueAt,
    entry.status,
    entry.sentAt,
    entry.error,
    entry.syncedAt,
    entry.gone,
  ]);

/** Ask Buffer about every entry of `ledger`, one lookup at a time. Changes nothing. */
export async function lookUp(ledger: Ledger, lookup: Lookup): Promise<Lookups> {
  const out: Lookups = { found: new Map(), failures: [], skipped: [], claimed: [] };
  for (const [key, entry] of Object.entries(ledger)) {
    if (!isSent(entry)) {
      out.claimed.push(key);
      continue;
    }
    if (entry.gone) {
      out.skipped.push(key);
      continue;
    }
    try {
      out.found.set(key, { id: entry.id, print: entryPrint(entry), live: await lookup(entry.id) });
    } catch (error) {
      out.failures.push({ key, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}

/** Merge what Buffer said into `ledger` as it is now. The input is not modified. */
export function applyLookups(ledger: Ledger, lookups: Lookups, now: Date): SyncResult {
  const out: Ledger = { ...ledger };
  const result: SyncResult = {
    ledger: out,
    changed: [],
    failures: [...lookups.failures],
    skipped: [...lookups.skipped],
    claimed: [...lookups.claimed],
    unchanged: [],
  };
  for (const [key, { id, print, live }] of lookups.found) {
    const entry = ledger[key];
    if (!isSent(entry) || entry.id !== id || entryPrint(entry) !== print) {
      result.failures.push({
        key,
        message: "changed in the ledger while sync ran; run sync again",
      });
      continue;
    }
    const merged = mergeEntry(entry, live, now);
    if (!merged.changes.length) {
      result.unchanged.push(key);
      continue;
    }
    out[key] = merged.entry;
    result.changed.push({ key, entry: merged.entry, changes: merged.changes });
  }
  return result;
}
