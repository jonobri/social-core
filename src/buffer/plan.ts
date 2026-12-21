/**
 * Checks and Buffer inputs for a set's posts. Pure: no network, no files (file existence is
 * passed in), so every rule here is unit-tested.
 */
import type {
  CardRef,
  Channel,
  Delivery,
  PostSet,
  PostVariant,
  Service,
  SocialPost,
} from "./types.js";

/**
 * Text limits are Buffer's (developers.buffer.com/guides/character-limits) and match the
 * studio's `POST_LIMITS`. X's is the free-account limit, the safe one; X counts every link
 * as 23 characters (`postLength`). Bluesky counts graphemes, not characters, and Buffer
 * shortens its links, so a plain length check there is conservative: a post this passes
 * will fit. Image limits are the networks' own; LinkedIn's is Buffer's limit of 9.
 */
export const LIMITS: Record<Service, { text: number; images: number }> = {
  instagram: { text: 2196, images: 10 },
  linkedin: { text: 3000, images: 9 },
  twitter: { text: 280, images: 4 },
  bluesky: { text: 300, images: 4 },
  threads: { text: 500, images: 10 },
  facebook: { text: 5000, images: 10 },
};

/** Longest post text each network takes, in characters (X weighs them; see `postLength`). */
export const POST_LIMITS: Record<Service, number> = Object.fromEntries(
  Object.entries(LIMITS).map(([s, l]) => [s, l.text]),
) as Record<Service, number>;

/**
 * The code point ranges X counts as one character (twitter-text v3: Latin and most
 * scripts, and general punctuation such as dashes and curly quotes). Every other code
 * point counts as two: arrows (→), the ellipsis (…), CJK and emoji.
 */
const X_SINGLE: readonly [number, number][] = [
  [0, 4351],
  [8192, 8205],
  [8208, 8223],
  [8242, 8247],
];

/**
 * Characters a post's text counts for on a network. X counts every link as 23 and weighs
 * the rest (`X_SINGLE`); an emoji sequence is counted per code point, so it can only
 * overcount. Every other network counts code points.
 */
export function postLength(service: Service, text: string): number {
  if (service !== "twitter") return Array.from(text).length;
  let n = 0;
  const rest = text.normalize("NFC").replace(/https?:\/\/\S+/g, () => {
    n += 23;
    return "";
  });
  for (const ch of rest) {
    const cp = ch.codePointAt(0)!;
    n += X_SINGLE.some(([a, b]) => cp >= a && cp <= b) ? 1 : 2;
  }
  return n;
}

/** A link in post text, as X sees one. */
const LINK = /https?:\/\/\S/;

/** Every card a network's version of a post uses, a thread's included. */
export const variantCards = (variant: PostVariant): CardRef[] => [
  ...variant.cards,
  ...(variant.thread ?? []).flatMap((p) => p.cards),
];

/** The JPEG `social:shoot` writes beside each card's PNG: `social-out/<set>/<card>-<format>.jpg`. Buffer gets this file. */
export const cardFile = (ref: CardRef) => `${ref.card}-${ref.format}.jpg`;

/** Alt text by studio card id. A carousel slide ("02-quote") falls back to the single of the same id. */
export const altFor = (set: PostSet, ref: CardRef) =>
  set.alt[ref.card] ?? set.alt[ref.card.replace(/^\d+-/, "")];

/** Everything wrong with one network's version of a post, before anything leaves this machine. */
export function checkVariant(
  set: PostSet,
  service: Service,
  variant: PostVariant,
  fileExists: (file: string) => boolean,
): string[] {
  const limit = LIMITS[service];
  const problems: string[] = [];
  const length = postLength(service, variant.text);
  if (!variant.text.trim()) problems.push("no text");
  if (length > limit.text) problems.push(`${length} characters, limit ${limit.text}`);
  if (/\s—|—\s/.test(variant.text)) problems.push("spaced em dash");
  if (service === "twitter" && LINK.test(variant.text))
    problems.push("a link in the first post: X shows those to fewer people, so put it in `reply`");
  if (variant.thread && service !== "twitter") problems.push("a thread is X only");
  variant.thread?.forEach((p, i) => {
    // The first post is number 1.
    const which = `thread post ${i + 2}`;
    const n = postLength(service, p.text);
    if (!p.text.trim()) problems.push(`${which} has no text`);
    if (n > limit.text) problems.push(`${which} is ${n} characters, limit ${limit.text}`);
    if (/\s—|—\s/.test(p.text)) problems.push(`spaced em dash in ${which}`);
    if (LINK.test(p.text))
      problems.push(`a link in ${which}: links go at the end of a thread, in \`reply\``);
    if (p.cards.length > limit.images)
      problems.push(`${which} has ${p.cards.length} images, limit ${limit.images}`);
  });
  if (variant.reply !== undefined) {
    const replyLength = postLength(service, variant.reply);
    if (service !== "twitter") problems.push("a reply is X only");
    if (!variant.reply.trim()) problems.push("an empty reply");
    else if (!variant.reply.replace(/https?:\/\/\S+/g, "").trim())
      problems.push("a reply that is only a link: say what it is (“Listen here:”, “Read more:”)");
    if (replyLength > limit.text) problems.push(`reply is ${replyLength} characters, limit ${limit.text}`);
    if (/\s—|—\s/.test(variant.reply)) problems.push("spaced em dash in the reply");
  }
  if (!variant.cards.length) problems.push("no cards");
  if (variant.document && service !== "linkedin") problems.push("document posts are LinkedIn only");
  if (!variant.document && variant.cards.length > limit.images)
    problems.push(`${variant.cards.length} images, limit ${limit.images}`);
  for (const ref of variantCards(variant)) {
    if (ref.format === "story")
      problems.push(`${ref.card} is a story; stories are posted by hand, not through Buffer`);
    if (!fileExists(cardFile(ref)))
      problems.push(`${cardFile(ref)} isn't rendered (pnpm social:shoot ${set.slug})`);
    if (!altFor(set, ref)) problems.push(`${ref.card} has no alt text`);
  }
  return problems;
}

export interface Job {
  post: SocialPost;
  service: Service;
  variant: PostVariant;
  channel: Channel;
}

/** Pair each network version of a post with the connected channel for it. Two channels on one network is ambiguous: pass `only`. */
export function pairChannels(
  posts: SocialPost[],
  channels: Channel[],
  only?: string[],
): { jobs: Job[]; unmatched: Service[]; ambiguous: Service[] } {
  const jobs: Job[] = [];
  const unmatched = new Set<Service>();
  const ambiguous = new Set<Service>();
  for (const post of posts) {
    for (const [name, variant] of Object.entries(post.variants) as [Service, PostVariant][]) {
      const matches = channels.filter((c) => c.service === name && (!only || only.includes(c.id)));
      if (matches.length > 1) ambiguous.add(name);
      else if (!matches[0]) unmatched.add(name);
      else jobs.push({ post, service: name, variant, channel: matches[0] });
    }
  }
  return { jobs, unmatched: [...unmatched], ambiguous: [...ambiguous] };
}

/** Why a channel can't take this delivery, or null if it can. */
export function channelProblem(channel: Channel, delivery: Delivery): string | null {
  if (channel.isLocked) return "locked: the Buffer plan's channel limit is reached";
  if (channel.isDisconnected && delivery.kind !== "draft")
    return "disconnected: reconnect it in Buffer first";
  return null;
}

/** One send per post and channel; the ledger (`ledger.ts`) is keyed by this. */
export const jobKey = (job: Job) => `${job.post.id}/${job.channel.id}`;

/** The PDF's name, and its key among the uploaded URLs. */
export const documentName = (job: Job) => `${job.post.id}-${job.service}.pdf`;

/**
 * Buffer's input for one job. An X post with a `thread` or a `reply` goes as a thread: Buffer publishes
 * `metadata.twitter.thread` in order, each post replying to the one before, and the first
 * item must repeat the post's own text and assets.
 */
export function createPostInput(
  set: PostSet,
  job: Job,
  urls: Map<string, string>,
  delivery: Delivery,
) {
  const images = (cards: CardRef[]) =>
    cards.map((ref) => ({
      image: { url: urls.get(cardFile(ref)), metadata: { altText: altFor(set, ref) } },
    }));
  const first = job.variant.cards[0];
  const assets = job.variant.document
    ? [
        {
          document: {
            url: urls.get(documentName(job)),
            thumbnailUrl: first ? urls.get(cardFile(first)) : undefined,
            title: job.variant.document,
          },
        },
      ]
    : images(job.variant.cards);
  const { thread = [], reply } = job.variant;
  const metadata =
    job.service === "instagram"
      ? { instagram: { type: "post", shouldShareToFeed: true } }
      : job.service === "twitter" && (thread.length > 0 || reply !== undefined)
        ? {
            twitter: {
              thread: [
                { text: job.variant.text, assets },
                ...thread.map((p) => ({ text: p.text, assets: images(p.cards) })),
                ...(reply !== undefined ? [{ text: reply, assets: [] }] : []),
              ],
            },
          }
        : undefined;
  return {
    channelId: job.channel.id,
    text: job.variant.text,
    schedulingType: "automatic",
    mode: delivery.kind === "at" ? "customScheduled" : "addToQueue",
    ...(delivery.kind === "at" ? { dueAt: delivery.dueAt } : {}),
    saveToDraft: delivery.kind === "draft",
    assets,
    ...(metadata ? { metadata } : {}),
  };
}

/** The same post, edited in place rather than created again. */
export function editPostInput(
  set: PostSet,
  job: Job,
  urls: Map<string, string>,
  delivery: Delivery,
  id: string,
) {
  const input = createPostInput(set, job, urls, delivery);
  return { ...input, channelId: undefined, id };
}

/** Why an existing Buffer post must not be overwritten, or null if it can be. */
export function editProblem(existing: { status: string; text: string }, job: Job): string | null {
  if (!["draft", "scheduled", "buffer"].includes(existing.status))
    return `already ${existing.status}`;
  if (existing.text !== job.variant.text)
    return "its text was changed in Buffer or here; pass --overwrite to replace it";
  return null;
}

/** `--at` and `--first` must name a future time with its own UTC offset, so it can't slip. */
export function parseAt(value: string, now = new Date(), flag = "--at"): string {
  if (!/T\d\d:\d\d.*(Z|[+-]\d\d:\d\d)$/.test(value))
    throw new Error(
      `${flag} needs a date, time and offset, e.g. 2026-11-25T07:45+11:00 (got ${value})`,
    );
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Not a date: ${value}`);
  if (date <= now) throw new Error(`${value} is in the past`);
  return date.toISOString();
}
