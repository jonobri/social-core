/**
 * Claims: how two people sending the same set at once can't both post.
 *
 * Before `send` calls Buffer for a job (one post on one channel), it writes a claim for the
 * job's ledger key, in the same conditional write (`updateLedger`) that confirms nothing
 * holds the key. Only one writer's claim can land; the other re-reads, finds the claim and
 * skips the job. Then:
 *
 * - Buffer accepts the post: the claim becomes the normal sent entry (`finishClaim`).
 * - Buffer clearly refuses it: the claim is removed (`dropClaim`), so the job can be sent again.
 * - The send stops in between (a crash, a lost connection, a Buffer reply that never came
 *   or can't be read): the claim stays. After 15 minutes (`STALE_CLAIM_MS`) it is an
 *   interrupted send. Nobody can tell from the ledger whether Buffer got the post, so `send`
 *   refuses the job until a person has checked Buffer. If Buffer has no such post,
 *   `social:buffer release` removes the stale claim (`releaseStale`); if it has, `release
 *   --buffer-id <id>` records that post (`finishClaim`), so it is never sent twice.
 *
 * Every function here edits the ledger it is given and says whether it changed it, so each
 * can be an `updateLedger` change that is re-applied after a conflict. Pure: no network, no
 * files.
 */
import { claimState, inBuffer } from "../status.js";
import { isSent, type Claim, type Ledger, type SentEntry, type Service } from "./types.js";

export type ClaimOutcome =
  /** The claim is written: send the job. */
  | { kind: "claimed" }
  /** This send's own claim is already there (a write that landed, then reported an error). */
  | { kind: "mine" }
  /** The post is already in Buffer. */
  | { kind: "sent" }
  /** Someone else is sending it now. */
  | { kind: "busy"; claim: Claim }
  /** An earlier send stopped part-way: check Buffer, then release it, or record Buffer's post with `release --buffer-id`. */
  | { kind: "interrupted"; claim: Claim };

/**
 * Claim `key` for this send, unless the job is already in Buffer or held by a claim.
 * `again` (`send --again`) claims a job that is already in Buffer, to send it twice. A job
 * whose post was deleted in Buffer is claimed as if new. Changes the ledger only when the
 * outcome is `claimed`.
 */
export function takeClaim(
  ledger: Ledger,
  key: string,
  service: Service,
  claim: Claim,
  now: Date,
  again = false,
): ClaimOutcome {
  const entry = ledger[key];
  if (entry?.claim) {
    if (entry.claim.token === claim.token) return { kind: "mine" };
    return claimState(entry.claim, now) === "interrupted"
      ? { kind: "interrupted", claim: entry.claim }
      : { kind: "busy", claim: entry.claim };
  }
  if (inBuffer(entry) && !again) return { kind: "sent" };
  ledger[key] = isSent(entry) ? { ...entry, claim } : { service, claim };
  return { kind: "claimed" };
}

/**
 * How `finishClaim` found the key:
 * - `mine`: it held this send's claim; the sent entry replaces it.
 * - `recorded`: it already holds this Buffer post (an earlier write of this same result
 *   landed, then reported an error). Nothing changes.
 * - `released`: the claim was released while the send ran and nothing else holds the key;
 *   the sent entry is written anyway, because the post is in Buffer.
 * - `conflict`: someone else's claim, or another Buffer post, holds the key now. It is left
 *   as it is, so this post is not recorded: the caller says so, with its id.
 */
export type FinishOutcome = "mine" | "recorded" | "released" | "conflict";

/** Buffer accepted the post: the key becomes its sent entry, unless something else holds it now. Changes the ledger for `mine` and `released`. */
export function finishClaim(
  ledger: Ledger,
  key: string,
  token: string,
  sent: SentEntry,
): FinishOutcome {
  const now = ledger[key];
  const { claim: _claim, ...entry } = sent;
  if (isSent(now) && now.id === sent.id) return "recorded";
  if (now?.claim && now.claim.token !== token) return "conflict";
  if (!now?.claim && isSent(now)) return "conflict";
  const mine = now?.claim?.token === token;
  ledger[key] = entry;
  return mine ? "mine" : "released";
}

/** Whether `finishClaim`'s outcome changed the ledger (an `updateLedger` change returns this). */
export const finishChanged = (outcome: FinishOutcome) =>
  outcome === "mine" || outcome === "released";

/** Buffer refused the post: remove this send's claim, leaving any earlier entry it was on. Changes nothing if the claim isn't there. */
export function dropClaim(ledger: Ledger, key: string, token: string): boolean {
  const entry = ledger[key];
  if (entry?.claim?.token !== token) return false;
  if (isSent(entry)) {
    const { claim: _claim, ...rest } = entry;
    ledger[key] = rest;
  } else {
    delete ledger[key];
  }
  return true;
}

export interface Released {
  /** Stale claims removed, by key. */
  released: { key: string; claim: Claim }[];
  /** Claims still within 15 minutes: left alone. */
  active: { key: string; claim: Claim }[];
}

/**
 * Remove the stale claims on the keys `which` picks. A claim on an earlier entry (a send
 * again) leaves that entry; a claim alone goes. Claims younger than 15 minutes stay: their
 * send may still be running.
 */
export function releaseStale(ledger: Ledger, which: (key: string) => boolean, now: Date): Released {
  const out: Released = { released: [], active: [] };
  for (const [key, entry] of Object.entries(ledger)) {
    if (!entry.claim || !which(key)) continue;
    if (claimState(entry.claim, now) === "sending") {
      out.active.push({ key, claim: entry.claim });
      continue;
    }
    out.released.push({ key, claim: entry.claim });
    dropClaim(ledger, key, entry.claim.token);
  }
  return out;
}
