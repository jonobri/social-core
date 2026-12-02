/**
 * Where a set is in its life, from its Buffer ledger (the shared store, `buffer/ledger.ts`):
 *
 * - `unknown`: the ledger couldn't be read and there is no saved copy, so nobody can tell
 *   what has been sent. Never archived; never reads as safe to send.
 * - `interrupted`: a claim (`Claim` in `buffer/types.ts`) with no Buffer post is older than
 *   15 minutes: a send stopped part-way. Someone checks Buffer, then runs
 *   `social:buffer release` (no post there) or `release --buffer-id` (Buffer has it). Never
 *   archived.
 * - `sending`: someone holds a claim on a job right now.
 * - `new`: nothing sent to Buffer yet.
 * - `drafts`: some posts are in Buffer, but at least one is still a draft or not sent to
 *   every network it was planned for.
 * - `queued`: every post is in a Buffer queue or scheduled, but at least one queued post's
 *   time isn't known (sent before the ledger recorded queue times).
 * - `scheduled`: every post has a time, and at least one hasn't come yet.
 * - `posted`: every post's time has passed. Posted sets are archived: off the studio's
 *   front page, on its archive page. An `ongoing` set isn't, because more posts will come
 *   from its spare cards, until its `postedAt` has passed.
 * - `failed`: Buffer reports an error for at least one post (`status: "error"`, recorded by
 *   `social:buffer sync`). Never archived, whatever the other posts did.
 *
 * `social:buffer sync` records Buffer's own view on each entry, and that wins over how the
 * entry was sent: an entry `gone` from Buffer is ignored (its post counts as not sent) unless
 * Buffer had already published it, in which case it still went out; a
 * `status` of `draft` or `needs_approval` counts as a draft whatever its `kind`; a `status` of
 * `sent` is out at its `sentAt` (else its `dueAt`, else when it was synced). Entries without
 * these fields (never synced) go by `kind` and `dueAt` alone.
 *
 * A post is sent when it has a ledger entry for every network the set's plan gives it
 * (`planned`). Entries from before the ledger recorded networks have no `service`; for a
 * post with one of those, any entry counts. Without a plan, any entry counts.
 *
 * A claim never counts as sent. An entry that carries a claim because it is being sent again
 * still counts as the earlier post it records.
 *
 * A set that went out some other way (by hand in Buffer, or before the studio) sets
 * `postedAt` (ISO 8601) in its spec, and is posted from that date once it has passed.
 */
import {
  isSent,
  type Claim,
  type Ledger,
  type LedgerEntry,
  type SentEntry,
} from "./buffer/types.js";

/** What status needs of a studio's set. */
export interface StatusSpec {
  posts: readonly { id: string }[];
  /**
   * For a set that went out some other way (by hand, or before the studio): when its last
   * post went out, ISO 8601. The set is archived once this has passed.
   */
  postedAt?: string;
  /**
   * More posts will come from the set's spare cards (a podcast episode's other quotes): its
   * posts going out doesn't archive it. Its `postedAt` does, once that has passed.
   */
  ongoing?: boolean;
}

export type SetStatus =
  | { state: "unknown" }
  | { state: "interrupted"; by: string; at: string }
  | { state: "sending"; by: string }
  | { state: "new" }
  | { state: "drafts"; sent: number; total: number }
  | { state: "queued" }
  | { state: "scheduled"; next: string; last: string }
  | { state: "posted"; postedAt: string }
  | { state: "failed" };

/** An ISO 8601 date or date-time: "2026-12-04", "2026-12-04T07:45:00+11:00". */
export const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** The date `iso` names, or undefined if it isn't an ISO 8601 date. */
export const isoTime = (iso: string | undefined): number | undefined => {
  if (!iso || !ISO_DATE.test(iso)) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
};

/** The post id an entry is for: ledger keys are `<post id>/<channel id>`. */
const postOf = (key: string) => key.slice(0, key.lastIndexOf("/"));

/** Buffer published it (as last synced). */
export const wasSent = (e: SentEntry) => e.status === "sent" || isoTime(e.sentAt) !== undefined;

/** The entry's post is in Buffer: Buffer accepted it, and it wasn't deleted there before it published. A claim alone never is. */
export const inBuffer = (e: LedgerEntry | undefined): e is SentEntry =>
  isSent(e) && (!e.gone || wasSent(e));

/** Entries that count: posts Buffer accepted, less those `gone` from Buffer before it published them. Claims never count. */
export const liveEntries = (ledger: Ledger): [string, SentEntry][] =>
  Object.entries(ledger).filter((kv): kv is [string, SentEntry] => inBuffer(kv[1]));

/** A claim older than this with no Buffer post is an interrupted send. */
export const STALE_CLAIM_MS = 15 * 60_000;

/** A claim is `sending` for 15 minutes, then `interrupted`. A claim with no readable time is interrupted. */
export function claimState(claim: Claim, now: Date): "sending" | "interrupted" {
  const t = isoTime(claim.at);
  return t !== undefined && now.getTime() - t <= STALE_CLAIM_MS ? "sending" : "interrupted";
}

/** Won't publish by itself: Buffer's status when synced, else how it was sent. */
export const isDraft = (e: SentEntry) =>
  e.status ? e.status === "draft" || e.status === "needs_approval" : e.kind === "draft";

/** When the entry goes (or went) out: a sent post at its `sentAt`, anything else at its `dueAt`. */
export const outAt = (e: SentEntry) =>
  wasSent(e)
    ? [e.sentAt, e.dueAt, e.syncedAt, e.at].find((t) => isoTime(t) !== undefined)
    : e.dueAt;

/** Post ids the ledger has entries for that the set no longer has (renamed or removed). */
export const strayPosts = (spec: Pick<StatusSpec, "posts">, ledger: Ledger): string[] => {
  const ids = new Set(spec.posts.map((p) => p.id));
  return [...new Set(liveEntries(ledger).map(([key]) => postOf(key)))].filter((id) => !ids.has(id));
};

function sentInFull(entries: SentEntry[], planned: readonly string[] | undefined): boolean {
  if (!entries.length) return false;
  if (!planned || entries.some((e) => !e.service)) return true;
  const got = new Set(entries.map((e) => e.service));
  return planned.every((s) => got.has(s as LedgerEntry["service"]));
}

export function setStatus(
  spec: Pick<StatusSpec, "posts" | "postedAt">,
  ledger: Ledger,
  now: Date,
  planned?: Readonly<Record<string, readonly string[]>>,
): SetStatus {
  const manual = isoTime(spec.postedAt);
  if (spec.postedAt && manual !== undefined && manual <= now.getTime())
    return { state: "posted", postedAt: spec.postedAt };
  const claims = Object.values(ledger).flatMap((e) => (e.claim ? [e.claim] : []));
  const interrupted = claims.find((c) => claimState(c, now) === "interrupted");
  if (interrupted) return { state: "interrupted", by: interrupted.by, at: interrupted.at };
  if (claims[0]) return { state: "sending", by: claims[0].by };
  const entries = liveEntries(ledger);
  if (!entries.length) return { state: "new" };
  const ids = spec.posts.map((p) => p.id);
  const byPost = new Map<string, SentEntry[]>(ids.map((id) => [id, []]));
  for (const [key, entry] of entries) byPost.get(postOf(key))?.push(entry);
  const sent = ids.filter((id) => sentInFull(byPost.get(id) ?? [], planned?.[id])).length;
  const mine = [...byPost.values()].flat();
  if (mine.some((e) => e.status === "error")) return { state: "failed" };
  if (!ids.length || sent < ids.length || mine.some(isDraft))
    return { state: "drafts", sent, total: ids.length };
  const due = mine.map(outAt);
  if (due.some((d) => isoTime(d) === undefined)) return { state: "queued" };
  const sorted = (due as string[]).sort((a, b) => Date.parse(a) - Date.parse(b));
  const last = sorted[sorted.length - 1] ?? "";
  const next = sorted.find((d) => Date.parse(d) > now.getTime());
  return next ? { state: "scheduled", next, last } : { state: "posted", postedAt: last };
}

/** Off the front page: posted, and not an `ongoing` set still waiting for its `postedAt`. */
export const isArchived = (status: SetStatus, spec: Pick<StatusSpec, "ongoing" | "postedAt"> = {}) =>
  status.state === "posted" && (!spec.ongoing || status.postedAt === spec.postedAt);

/** A date in Melbourne, or "no date" if `iso` isn't one. */
export function formatDate(iso: string, options: Intl.DateTimeFormatOptions): string {
  const t = Date.parse(iso);
  return Number.isFinite(t)
    ? new Intl.DateTimeFormat("en-AU", { ...options, timeZone: "Australia/Melbourne" }).format(t)
    : "no date";
}

/** "Ledger not read", "Interrupted send, by Ethan", "Sending, by Ethan", "Not sent", "2 of 3 posts in Buffer", "Queued in Buffer", "Scheduled, next 4 Dec", "Posted 4 Dec 2026", "Failed in Buffer". */
export function statusLabel(status: SetStatus): string {
  switch (status.state) {
    case "unknown":
      return "Ledger not read";
    case "interrupted":
      return `Interrupted send, by ${status.by}`;
    case "sending":
      return `Sending, by ${status.by}`;
    case "new":
      return "Not sent";
    case "drafts":
      return `${status.sent} of ${status.total} posts in Buffer`;
    case "queued":
      return "Queued in Buffer";
    case "scheduled":
      return `Scheduled, next ${formatDate(status.next, { day: "numeric", month: "short" })}`;
    case "posted":
      return `Posted ${formatDate(status.postedAt, { day: "numeric", month: "short", year: "numeric" })}`;
    case "failed":
      return "Failed in Buffer";
  }
}
