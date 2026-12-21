/** Networks we post to, by Buffer's `service` name. */
export type Service = "instagram" | "linkedin" | "twitter" | "bluesky" | "threads" | "facebook";

/**
 * A rendered card: `social-out/<set>/<card>-<format>.png`, with a same-name `.jpg` for
 * Buffer. `card` is a studio card id: a slide id ("01-cover") for a carousel slide, the
 * card's own id for a single. Stories are rendered for manual posting and never go to Buffer.
 */
export interface CardRef {
  card: string;
  /** The studio's format id: "feed", "landscape", "story"… */
  format: string;
}

/** One post of an X thread. */
export interface ThreadPost {
  text: string;
  cards: CardRef[];
}

export interface PostVariant {
  text: string;
  cards: CardRef[];
  /** LinkedIn only: send the cards as one swipeable PDF with this title. */
  document?: string;
  /** X only: more posts in a thread under the first, each with its own cards, before `reply`. */
  thread?: ThreadPost[];
  /**
   * X only: the last post of the thread, with no cards. X shows a post that carries a link
   * to fewer people, so on X the link goes here and the posts above have none. It says
   * what the link is ("Listen here: <url>"), never the link alone.
   */
  reply?: string;
}

export interface SocialPost {
  id: string;
  variants: Partial<Record<Service, PostVariant>>;
}

export interface PostSet {
  slug: string;
  /** Alt text by studio card id (carousel slides by slide id, singles by card id). */
  alt: Record<string, string>;
  posts: SocialPost[];
}

export interface Channel {
  id: string;
  name: string;
  service: string;
  /** Over the plan's channel limit: Buffer refuses even drafts. */
  isLocked: boolean;
  /** Needs reconnecting in Buffer: drafts save, but nothing publishes. */
  isDisconnected: boolean;
}

/** When Buffer should publish. `draft` never publishes by itself. */
export type Delivery = { kind: "draft" } | { kind: "queue" } | { kind: "at"; dueAt: string };

/**
 * A person sending a job right now: written to the ledger, in the same conditional write
 * that confirms nobody else holds the job, before `send` calls Buffer. Two people sending
 * the same set at once can't both post (`claims.ts`).
 */
export interface Claim {
  /** Who is sending: `git config user.name`, else `$USER`. */
  by: string;
  /** When the claim was made (UTC). */
  at: string;
  /** A random id for this one send, so a retried write knows the claim is its own. */
  token: string;
}

/**
 * One send recorded in the set's ledger, keyed by `<post id>/<channel id>`. The ledger is
 * one shared file in the team's private Blob store (`ledger.ts`), so a rerun on anyone's
 * machine can't post twice.
 */
export interface SentEntry {
  /** Buffer's post id. */
  id: string;
  /** How it was sent; `schedule` changes a draft's entry to `at`, and `sync` to what Buffer has now. */
  kind: Delivery["kind"];
  /** The network it went to. Entries recorded before this field existed have none. */
  service?: Service;
  /** When it was recorded (UTC). */
  at: string;
  /** When Buffer will publish it (UTC): the time given, or the queue slot Buffer chose. `sync` sets Buffer's current time. */
  dueAt?: string;
  /** Buffer's status for the post when `sync` last read it. Entries never synced have none. */
  status?: PostStatus;
  /** When Buffer published it (UTC), once Buffer reports it. Set by `sync`. */
  sentAt?: string;
  /** Buffer's message for a post whose status is `error`. Set by `sync`. */
  error?: string;
  /** When `sync` last changed this entry to match Buffer (UTC). A sync that finds nothing new leaves it alone. */
  syncedAt?: string;
  /**
   * When `sync` found Buffer no longer has the post (UTC): deleted in Buffer. The entry is
   * kept as a record, and the studio ignores it, so the post counts as not sent.
   */
  gone?: string;
  /** Someone is sending this job again (`--again`, or a post deleted in Buffer). The entry still describes the earlier post. */
  claim?: Claim;
}

/** A job someone is sending for the first time: claimed, and not yet accepted by Buffer. Never counts as sent. */
export interface ClaimEntry {
  id?: undefined;
  service: Service;
  claim: Claim;
}

export type LedgerEntry = SentEntry | ClaimEntry;

export type Ledger = Record<string, LedgerEntry>;

/** The entry records a post Buffer accepted (it may also carry a claim for a send again). */
export const isSent = (e: LedgerEntry | undefined): e is SentEntry => e?.id !== undefined;

/** Buffer's `PostStatus` values. `needs_approval` waits for someone to approve it in Buffer. */
export type PostStatus = "draft" | "needs_approval" | "scheduled" | "sending" | "sent" | "error";

/** Buffer's `ShareMode`: how a non-draft post was given its time. */
export type ShareMode = "addToQueue" | "shareNext" | "shareNow" | "customScheduled";

/** A post as Buffer has it now (`getLivePost`), the fields `sync` reads. */
export interface LivePost {
  id: string;
  status: PostStatus;
  dueAt: string | null;
  sentAt: string | null;
  shareMode: ShareMode;
  error: { message: string | null } | null;
}
