/**
 * Send social studio cards to Buffer.
 *
 *   pnpm social:buffer channels                      organisations and their channels (read-only)
 *   pnpm social:buffer plan <set> [post]             check and print; sends nothing
 *   pnpm social:buffer send <set> <post|all>         save drafts in Buffer
 *   pnpm social:buffer update <set> <post|all>       refresh what send created, as drafts
 *   pnpm social:buffer schedule <set> [post] [--first 2026-12-01T07:45+11:00] [--time 07:45] [--gap 3] [--yes]
 *                                                    give the drafts times: every post at 07:45 Melbourne,
 *                                                    weekdays, gap days apart, one per channel per day
 *   pnpm social:buffer sync <set|all>                read-only: bring the ledger into step with Buffer
 *                                                    (status, times, sent, gone); changes nothing in Buffer
 *   pnpm social:buffer release <set> <post|all> [service]
 *                                                    remove interrupted sends' claims (older than 15 minutes,
 *                                                    no Buffer post), once you have checked Buffer
 *   … release <set> <post> <service> --buffer-id <id> Buffer did get it: record that post instead
 *   pnpm social:buffer ledger show <set>             print the set's shared ledger (read-only)
 *   pnpm social:buffer ledger list                   the sets with a shared ledger (read-only)
 *   pnpm social:buffer ledger import <set> [--merge] copy a legacy studio/sets/<set>.buffer.json into the store
 *                                                    (--merge: add its entries the store lacks)
 *   … send|update … --queue --yes                     add to each channel's Buffer queue
 *   … send|update … --at 2026-12-01T07:45+11:00 --yes schedule at one instant
 *   … --only instagram,bluesky                       some networks
 *   … --channel <id>[,<id>]                          when a network has several channels
 *   … --org <id>                                     when the account has several organisations
 *                                                    (or BUFFER_ORG_ID in the environment or .env.local)
 *   … --again                                        send again (makes duplicates)
 *   … --overwrite                                    update a post whose text was edited in Buffer
 *
 * Buffer fetches images by URL when a post goes out, so `send` and `update` upload each
 * card's JPEG (the `.jpg` `pnpm social:shoot` writes beside the `.png`) and LinkedIn's PDF to
 * public hosting first (`buffer/host.ts`: Vercel Blob, or a Sanity project's CDN). There is
 * no "post now": a person publishes from Buffer, or asks for --queue, --at or schedule --yes.
 * Stories are rendered for posting by hand and never go to Buffer.
 *
 * What has gone to Buffer is recorded in the set's ledger (`buffer/ledger.ts`): a shared
 * Blob store, or committed files, as the studio chooses. Every write is a conditional
 * read-change-write that changes only its own keys (`updateLedger`). Before `send` calls
 * Buffer for a job it claims the job in the ledger (`buffer/claims.ts`), so two people
 * sending at once against one store can't both post it.
 *
 * Each studio runs this with its own `BufferStudio`: its sets, card folder, ledger store and
 * card hosting. Needs BUFFER_API_KEY (or BUFFER_KEY), and with a Blob ledger, for every
 * command but `plan` and `channels`, the ledger's token, in the environment or the studio's
 * .env.local. No path here prints a key or token.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  createPost,
  editPost,
  getChannels,
  getLivePost,
  getOrganizations,
  getPost,
  getScheduleChannels,
  isDefiniteRefusal,
} from "../buffer/client.js";
import {
  dropClaim,
  finishChanged,
  finishClaim,
  releaseStale,
  takeClaim,
  type ClaimOutcome,
  type FinishOutcome,
} from "../buffer/claims.js";
import { bufferKey, envValue } from "../buffer/env.js";
import { hostChoice, uploadPublic, type HostConfig } from "../buffer/host.js";
import {
  blobLedgerStore,
  fileLedgerStore,
  importLegacy,
  ledgerToken,
  ledgerTokenProblem,
  legacyLedgerFile,
  legacyLedgers,
  saveSnapshot,
  serialiseLedger,
  updateLedger,
  type LedgerConfig,
  type LedgerStore,
} from "../buffer/ledger.js";
import { jpegsToPdf } from "../buffer/pdf.js";
import {
  cardFile,
  channelProblem,
  checkVariant,
  createPostInput,
  documentName,
  editPostInput,
  editProblem,
  jobKey,
  pairChannels,
  parseAt,
  postLength,
  variantCards,
  type Job,
} from "../buffer/plan.js";
import {
  DEFAULT_GAP,
  DEFAULT_TIME,
  launchProblem,
  melbourneTime,
  nextFreeLaunch,
  parseGap,
  parseTime,
  planSchedule,
  type Scheduled,
} from "../buffer/schedule.js";
import { applyLookups, lookUp, type SyncField, type SyncResult } from "../buffer/sync.js";
import {
  isSent,
  type CardRef,
  type Delivery,
  type Ledger,
  type PostSet,
  type SentEntry,
  type Service,
  type SocialPost,
} from "../buffer/types.js";
import { claimState, inBuffer } from "../status.js";

/** One of a studio's sets, as `social:buffer` sees it. */
export interface StudioSet {
  slug: string;
  title: string;
  /** The set's posts, per network, with their cards and alt text. */
  postSet(): PostSet;
  /** Problems with the set itself; `error`s stop `send`. */
  issues(): { level: string; where: string; message: string }[];
}

/** What a studio gives `social:buffer`. */
export interface BufferStudio {
  /** The studio's root: paths in messages are relative to it. */
  repo: string;
  /** The studio's `.env.local`. */
  envFile: string;
  /** Where `social:shoot` writes cards: `<outDir>/<set>/<card>-<format>.jpg`. */
  outDir: string;
  sets(): StudioSet[];
  /** Where to add a set, for the message when there are none. */
  setsHint: string;
  /** A card format's size in CSS px, for LinkedIn's PDF pages. */
  formatSize(format: string): { width: number; height: number };
  ledger: LedgerConfig;
  host: HostConfig;
}

/** Run `social:buffer` for a studio with these arguments (`process.argv.slice(2)`). */
export async function runBufferCli(
  studio: BufferStudio,
  argv: string[] = process.argv.slice(2),
): Promise<void> {
  const REPO = studio.repo;
  const env = { envFile: studio.envFile };
  const SETS = studio.sets();
  const rel = (file: string) => path.relative(REPO, file);
  const args = argv;
  const flag = (name: string) => args.includes(`--${name}`);
  const value = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i < 0 ? undefined : args[i + 1];
  };
  const VALUE_FLAGS = [
    "--first",
    "--time",
    "--gap",
    "--at",
    "--only",
    "--channel",
    "--org",
    "--buffer-id",
  ];
  const words = args.filter(
    (a, i) => !a.startsWith("--") && !VALUE_FLAGS.includes(args[i - 1] ?? ""),
  );

  function fail(message: string): never {
    console.error(message);
    process.exit(1);
  }

  /* ------------------------------------------------------------- the ledger -- */

  /** Each Blob call gives up after this long, well inside the 15 minutes after which a claim counts as an interrupted send. */
  const BLOB_TIMEOUT_MS = 30_000;

  /** The studio's ledger store. A Blob store needs its token, and it must open the studio's store. */
  function store(): LedgerStore {
    const ledger = studio.ledger;
    if (ledger.kind === "file") return fileLedgerStore(ledger.dir);
    const token = ledgerToken(ledger, env);
    if (!token)
      return fail(
        `No ${ledger.tokenName}. send, update, schedule, release, sync and ledger read and write the shared Buffer ledger, so they need it. ${ledger.help}`,
      );
    const problem = ledgerTokenProblem(ledger, token);
    if (problem) return fail(problem);
    // @vercel/blob retries a failed call 10 times by default, backing off for up to half an hour; it reads this on every call.
    process.env.VERCEL_BLOB_RETRIES ??= "2";
    return blobLedgerStore(token, {
      timeoutMs: BLOB_TIMEOUT_MS,
      tokenHelp: { name: ledger.tokenName, help: ledger.help },
    });
  }

  /** The legacy ledger folder, for a Blob store that has one. */
  const legacyDir = studio.ledger.kind === "blob" ? studio.ledger.legacyDir : undefined;

  /** What to do about an interrupted send: either way round, so a post Buffer did get is never sent twice. */
  const interruptedHelp = (slug: string, postId: string, service: string) =>
    `Check Buffer for this post. If it isn't there, run pnpm social:buffer release ${slug} ${postId} ${service}, then send again. If it is, don't send it again: record it with pnpm social:buffer release ${slug} ${postId} ${service} --buffer-id <Buffer's post id>.`;

  /** A legacy `<legacyDir>/<slug>.buffer.json` holds what was sent before the shared store: nothing runs for the set until it is imported. */
  function noLegacy(slug: string) {
    if (!legacyDir) return;
    const file = legacyLedgerFile(slug, legacyDir);
    if (existsSync(file))
      fail(
        `${rel(file)} is a ledger from before the shared store. Import it first, with pnpm social:buffer ledger import ${slug}; until then social:buffer won't touch ${slug}.`,
      );
  }

  /** Keep the studio's fallback copy of a Blob ledger fresh. A failure here never stops a command. */
  function snapshot(slug: string, ledger: Ledger) {
    if (studio.ledger.kind !== "blob") return;
    try {
      saveSnapshot(slug, ledger, new Date(), studio.ledger.snapshotDir);
    } catch {
      // The studio falls back on an older copy, marked with its time.
    }
  }

  async function readShared(st: LedgerStore, slug: string): Promise<Ledger> {
    const { ledger } = await st.read(slug);
    snapshot(slug, ledger);
    return ledger;
  }

  /** `updateLedger`, then save the snapshot. */
  async function change(
    st: LedgerStore,
    slug: string,
    edit: (ledger: Ledger) => boolean,
  ): Promise<Ledger> {
    const ledger = await updateLedger(st, slug, edit);
    snapshot(slug, ledger);
    return ledger;
  }

  /** Who a claim names: `git config user.name`, else `$USER`. */
  function whoAmI(): string {
    try {
      const name = execFileSync("git", ["config", "user.name"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (name) return name;
    } catch {
      // no git, or no name set
    }
    return process.env.USER?.trim() || "someone";
  }

  const since = (iso: string) =>
    Number.isFinite(Date.parse(iso)) ? melbourneTime(new Date(iso)) : "an unknown time";

  function key(): string {
    try {
      return bufferKey(env);
    } catch (error) {
      return fail((error as Error).message);
    }
  }

  /** --org, else BUFFER_ORG_ID, else the account's only organisation; otherwise list them and stop. */
  async function organization(apiKey: string): Promise<string> {
    const orgs = await getOrganizations(apiKey);
    const list = () => orgs.map((o) => `  ${o.id}  ${o.name}`).join("\n");
    const wanted = value("org") ?? envValue(["BUFFER_ORG_ID"], env);
    if (wanted)
      return orgs.some((o) => o.id === wanted)
        ? wanted
        : fail(`No Buffer organisation ${wanted}. Organisations:\n${list()}`);
    if (orgs.length === 1 && orgs[0]) return orgs[0].id;
    if (!orgs.length) return fail("This Buffer account has no organisations.");
    return fail(`Several Buffer organisations; pass --org <id> or set BUFFER_ORG_ID:\n${list()}`);
  }

  function chosen(setSlug?: string, postId?: string) {
    const spec: StudioSet =
      SETS.find((s) => s.slug === setSlug) ??
      fail(
        SETS.length
          ? `Unknown set${setSlug ? ` ${setSlug}` : ""}. Sets: ${SETS.map((s) => s.slug).join(", ")}`
          : `No sets yet: ${studio.setsHint}.`,
      );
    const set: PostSet = spec.postSet();
    const only = value("only")?.split(",");
    const posts = set.posts
      .filter((p) => !postId || postId === "all" || p.id === postId)
      .map((p) => ({
        ...p,
        variants: Object.fromEntries(
          Object.entries(p.variants).filter(([s]) => !only || only.includes(s)),
        ) as SocialPost["variants"],
      }));
    if (!posts.some((p) => Object.keys(p.variants).length))
      fail(`Nothing matches. Posts: ${set.posts.map((p) => p.id).join(", ")}`);
    return { spec, set, posts, dir: path.join(studio.outDir, set.slug) };
  }

  /** Print every post with its problems. Returns whether all are clean. */
  function printPlan({ spec, set, posts, dir }: ReturnType<typeof chosen>): boolean {
    const errors = spec.issues().filter((i) => i.level === "error");
    errors.forEach((i) => console.log(`✗ ${i.where}: ${i.message}`));
    let clean = !errors.length;
    for (const post of posts) {
      for (const [service, variant] of Object.entries(post.variants) as [
        Service,
        NonNullable<SocialPost["variants"][Service]>,
      ][]) {
        const problems = checkVariant(set, service, variant, (f) => existsSync(path.join(dir, f)));
        clean &&= !problems.length;
        console.log(`\n── ${post.id} → ${service} (${postLength(service, variant.text)})`);
        console.log(variant.text);
        variant.thread?.forEach((p, i) =>
          console.log(
            `↳ ${i + 2} (${postLength(service, p.text)}): ${p.text} [${p.cards.map(cardFile).join(", ")}]`,
          ),
        );
        if (variant.reply !== undefined)
          console.log(`↳ reply (${postLength(service, variant.reply)}): ${variant.reply}`);
        console.log(
          `${variant.document ? `PDF “${variant.document}” ` : ""}[${variant.cards.map(cardFile).join(", ")}]`,
        );
        problems.forEach((p) => console.log(`  ✗ ${p}`));
      }
    }
    return clean;
  }

  /** One PDF page per card JPEG, each page the card's format size. */
  function toPdf(dir: string, cards: CardRef[]): Buffer {
    return jpegsToPdf(
      cards.map((ref) => ({
        jpeg: readFileSync(path.join(dir, cardFile(ref))),
        ...studio.formatSize(ref.format),
      })),
    );
  }

  async function send(update: boolean) {
    const picked = chosen(words[1], words[2] ?? fail("Name a post, or `all`."));
    const at = value("at");
    if (flag("queue") && at) fail("Use --queue or --at, not both.");
    let delivery: Delivery;
    try {
      delivery = at
        ? { kind: "at", dueAt: parseAt(at) }
        : { kind: flag("queue") ? "queue" : "draft" };
    } catch (error) {
      return fail((error as Error).message);
    }
    if (delivery.kind !== "draft" && !flag("yes"))
      fail("Queued and scheduled posts publish by themselves. Add --yes.");
    const { dir, set } = picked;
    noLegacy(set.slug);
    if (!printPlan(picked)) fail("\nFix the problems above. Nothing was sent.");

    const st = store();
    const apiKey = key();
    // Fail on a missing hosting token before anything goes to Buffer.
    let host: string;
    try {
      host = hostChoice(studio.host, env);
    } catch (error) {
      return fail((error as Error).message);
    }
    const channels = await getChannels(apiKey, await organization(apiKey));
    const { jobs, unmatched, ambiguous } = pairChannels(
      picked.posts,
      channels,
      value("channel")?.split(","),
    );
    if (ambiguous.length)
      fail(
        `Several channels for ${ambiguous.join(", ")}; pass --channel:\n${channels.map((c) => `  ${c.id}  ${c.service}  ${c.name}`).join("\n")}`,
      );
    if (unmatched.length) console.log(`\nNo channel for: ${unmatched.join(", ")}`);

    // What has already gone to Buffer, so a rerun can't double-post. Each job is checked again
    // when it is claimed, just before Buffer is called; this read decides what to upload.
    const ledger = await readShared(st, set.slug);
    const now = new Date();
    const held = (j: Job) => {
      const claim = ledger[jobKey(j)]?.claim;
      if (!claim || update) return false;
      console.log(
        claimState(claim, now) === "sending"
          ? `Being sent by ${claim.by} (since ${since(claim.at)}), skipped: ${j.post.id} → ${j.service}`
          : `✗ ${j.post.id} → ${j.service}: an interrupted send by ${claim.by} (${since(claim.at)}). ${interruptedHelp(set.slug, j.post.id, j.service)}`,
      );
      if (claimState(claim, now) === "interrupted") process.exitCode = 1;
      return true;
    };
    const fresh = jobs.filter((j) =>
      update
        ? inBuffer(ledger[jobKey(j)])
        : !held(j) && (flag("again") || !inBuffer(ledger[jobKey(j)])),
    );
    for (const j of fresh) {
      const entry = ledger[jobKey(j)];
      if (!update && isSent(entry) && entry.gone)
        console.log(`Deleted in Buffer, sending again: ${j.post.id} → ${j.service}`);
    }
    const todo = fresh.filter((j) => {
      const problem = channelProblem(j.channel, delivery);
      if (problem) {
        console.error(`✗ ${j.post.id} → ${j.service}: ${problem}`);
        process.exitCode = 1;
      } else if (j.channel.isDisconnected) {
        console.log(`! ${j.service} is disconnected: reconnect it in Buffer before it publishes`);
      }
      return !problem;
    });
    jobs
      .filter((j) => !fresh.includes(j) && (update || !ledger[jobKey(j)]?.claim))
      .forEach((j) =>
        console.log(
          `${update ? "Not in Buffer yet" : "Already in Buffer"}: ${j.post.id} → ${j.service}`,
        ),
      );
    if (!todo.length) return;

    console.log(`\nUploading to ${host}.`);
    const urls = new Map<string, string>();
    // A document post needs its PDF and its first card, as the thumbnail.
    const images = todo.flatMap((j) =>
      (j.variant.document ? j.variant.cards.slice(0, 1) : variantCards(j.variant)).map(cardFile),
    );
    for (const file of new Set(images)) {
      urls.set(
        file,
        await uploadPublic(
          studio.host,
          {
            slug: set.slug,
            file,
            bytes: readFileSync(path.join(dir, file)),
            contentType: "image/jpeg",
          },
          env,
        ),
      );
    }
    for (const job of todo.filter((j) => j.variant.document)) {
      const name = documentName(job);
      urls.set(
        name,
        await uploadPublic(
          studio.host,
          {
            slug: set.slug,
            file: name,
            bytes: toPdf(dir, job.variant.cards),
            contentType: "application/pdf",
          },
          env,
        ),
      );
    }
    const who = whoAmI();
    for (const job of todo) {
      const name = `${job.post.id} → ${job.channel.name} (${job.service})`;
      const k = jobKey(job);
      if (update) {
        await updateOne(st, set, job, name, apiKey, urls, delivery);
        continue;
      }
      // Claim the job in the same conditional write that confirms nobody holds it.
      const token = randomUUID();
      let outcome: ClaimOutcome | undefined;
      try {
        await change(st, set.slug, (l) => {
          outcome = takeClaim(
            l,
            k,
            job.service,
            { by: who, at: new Date().toISOString(), token },
            new Date(),
            flag("again"),
          );
          return outcome.kind === "claimed";
        });
      } catch (error) {
        console.error(
          `✗ ${name}: couldn't claim it in the ledger (${(error as Error).message}). Nothing was sent.`,
        );
        process.exitCode = 1;
        continue;
      }
      if (outcome?.kind === "sent") {
        console.log(`Already in Buffer (sent meanwhile): ${job.post.id} → ${job.service}`);
        continue;
      }
      if (outcome?.kind === "busy") {
        console.log(
          `Being sent by ${outcome.claim.by} (since ${since(outcome.claim.at)}), skipped: ${job.post.id} → ${job.service}`,
        );
        continue;
      }
      if (outcome?.kind === "interrupted") {
        console.error(
          `✗ ${name}: an interrupted send by ${outcome.claim.by} (${since(outcome.claim.at)}). ${interruptedHelp(set.slug, job.post.id, job.service)}`,
        );
        process.exitCode = 1;
        continue;
      }
      let post: Awaited<ReturnType<typeof createPost>>;
      try {
        post = await createPost(apiKey, createPostInput(set, job, urls, delivery));
      } catch (error) {
        // One network failing must not stop the rest. Only a clear refusal frees the job for a
        // rerun: after a lost or unreadable reply Buffer may have the post, so the claim stays.
        console.error(`✗ ${name}: ${(error as Error).message}`);
        process.exitCode = 1;
        if (!isDefiniteRefusal(error)) {
          console.error(
            `  ! Buffer may have this post anyway, so its claim stays and nobody can send it for now. ${interruptedHelp(set.slug, job.post.id, job.service)} (release waits until the claim is 15 minutes old.)`,
          );
          continue;
        }
        try {
          await change(st, set.slug, (l) => dropClaim(l, k, token));
        } catch (release) {
          console.error(
            `  ! The claim on ${k} couldn't be removed (${(release as Error).message}). In 15 minutes it shows as an interrupted send: check Buffer has no post for it, then run pnpm social:buffer release ${set.slug} ${job.post.id} ${job.service}.`,
          );
        }
        continue;
      }
      // A queued post's time is the queue slot Buffer gave it; record it so the studio knows when it goes out.
      const dueAt =
        delivery.kind === "at"
          ? delivery.dueAt
          : delivery.kind === "queue"
            ? (post.dueAt ?? undefined)
            : undefined;
      const sent: SentEntry = {
        id: post.id,
        kind: delivery.kind,
        service: job.service,
        at: new Date().toISOString(),
        ...(dueAt ? { dueAt } : {}),
      };
      let finished = "mine" as FinishOutcome;
      try {
        await change(st, set.slug, (l) => {
          finished = finishClaim(l, k, token, sent);
          return finishChanged(finished);
        });
      } catch (error) {
        console.error(
          `✗ ${name}: Buffer has it (post ${post.id}, ${post.status}), but the ledger couldn't record it (${(error as Error).message}). Don't send it again. In 15 minutes its claim shows as an interrupted send; then record the post with pnpm social:buffer release ${set.slug} ${job.post.id} ${job.service} --buffer-id ${post.id}.`,
        );
        process.exitCode = 1;
        continue;
      }
      if (finished === "conflict") {
        console.error(
          `✗ ${name}: Buffer has it (post ${post.id}, ${post.status}), but this send's claim was released while it ran and the ledger now holds another send of this post, so post ${post.id} wasn't recorded. Check Buffer for a duplicate and delete one.`,
        );
        process.exitCode = 1;
        continue;
      }
      if (finished === "released")
        console.log(
          `! ${k}: this send's claim had been released while it ran; recorded post ${post.id} anyway. Check Buffer for a duplicate.`,
        );
      console.log(`✓ ${name}: ${post.status}`);
    }
  }

  /** `update`: edit one post `send` created, then record it. No claim: the post already exists, and an edit can't duplicate it. */
  async function updateOne(
    st: LedgerStore,
    set: PostSet,
    job: Job,
    name: string,
    apiKey: string,
    urls: Map<string, string>,
    delivery: Delivery,
  ) {
    const k = jobKey(job);
    try {
      const entry = (await st.read(set.slug)).ledger[k];
      if (!inBuffer(entry)) throw new Error("not in the ledger");
      const id = entry.id;
      if (!flag("overwrite")) {
        const problem = editProblem(await getPost(apiKey, id), job);
        if (problem) throw new Error(problem);
      }
      const post = await editPost(apiKey, editPostInput(set, job, urls, delivery, id));
      const dueAt =
        delivery.kind === "at"
          ? delivery.dueAt
          : delivery.kind === "queue"
            ? (post.dueAt ?? undefined)
            : undefined;
      const sent: SentEntry = {
        id: post.id,
        kind: delivery.kind,
        service: job.service,
        at: new Date().toISOString(),
        ...(dueAt ? { dueAt } : {}),
      };
      let moved = false;
      await change(st, set.slug, (l) => {
        const now = l[k];
        // Someone sent it again meanwhile: the entry is another post now, so don't overwrite it.
        moved = !isSent(now) || now.id !== id;
        if (moved) return false;
        // Keep a claim someone holds on it (a send again in progress).
        l[k] = now?.claim ? { ...sent, claim: now.claim } : sent;
        return true;
      });
      if (moved) {
        console.error(
          `✗ ${name}: edited post ${id} in Buffer (${post.status}), but the ledger's entry for ${k} changed while this ran, so the edit wasn't recorded. Run pnpm social:buffer sync ${set.slug}.`,
        );
        process.exitCode = 1;
        return;
      }
      console.log(`✓ ${name}: ${post.status}`);
    } catch (error) {
      console.error(`✗ ${name}: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }

  /**
   * Give the drafts `send` made their times. Prints the plan; `--yes` applies it, editing
   * times only. Every post goes out at 07:45 Melbourne (or --time) on a weekday: the launch on
   * the next weekday free on every channel involved (or --first), each later post at least
   * --gap days after the one before on its channel, never two on one channel in a day.
   */
  async function schedule() {
    const { set, posts } = chosen(words[1], words[2]);
    let time: string;
    let gap: number;
    let first: string | undefined;
    try {
      time = parseTime(value("time") ?? DEFAULT_TIME);
      gap = parseGap(value("gap") ?? String(DEFAULT_GAP));
      const f = value("first");
      first = f === undefined ? undefined : parseAt(f, new Date(), "--first");
    } catch (error) {
      return fail((error as Error).message);
    }
    noLegacy(set.slug);
    const st = store();
    const ledger = await readShared(st, set.slug);
    if (!Object.keys(ledger).length)
      fail(`Nothing of ${set.slug} is in Buffer yet: run send first.`);
    const apiKey = key();
    const org = await organization(apiKey);
    const { jobs } = pairChannels(
      posts,
      await getChannels(apiKey, org),
      value("channel")?.split(","),
    );
    const ours = jobs.filter((j) => inBuffer(ledger[jobKey(j)]));
    if (!ours.length) fail(`None of these posts is in the ledger for ${set.slug}: run send first.`);
    const idOf = (j: Job) => (ledger[jobKey(j)] as SentEntry).id;
    const current = await Promise.all(ours.map((j) => getPost(apiKey, idOf(j))));
    ours.forEach((job, i) => {
      const now = current[i]!;
      if (now.status !== "draft")
        fail(
          `${job.post.id} → ${job.service} is ${now.status}, not a draft. Move scheduled posts in Buffer, or with update --at.`,
        );
      const problem = channelProblem(job.channel, { kind: "queue" }) ?? editProblem(now, job);
      if (problem) fail(`${job.post.id} → ${job.service}: ${problem}`);
    });
    const { channels: all, truncated } = await getScheduleChannels(apiKey, org);
    if (truncated)
      console.log(
        "! Buffer returned a full page of scheduled posts; days taken by later ones may be missed. Check the calendar in Buffer.",
      );
    const channels = all.filter((c) => ours.some((j) => j.channel.id === c.id));
    const orderOf = (postId: string) => set.posts.findIndex((p) => p.id === postId);
    const wanted = ours.map((j) => ({
      key: jobKey(j),
      channelId: j.channel.id,
      order: orderOf(j.post.id),
    }));
    // Posts of this set already scheduled on these channels (the launch, when only a later post
    // is being scheduled): later posts count their gap from them. Buffer's time wins over the ledger's.
    const scheduled: Scheduled[] = [];
    for (const [k, entry] of Object.entries(ledger)) {
      const [postId, channelId] = k.split("/");
      const order = orderOf(postId ?? "");
      if (
        !isSent(entry) ||
        entry.gone ||
        order < 0 ||
        !channelId ||
        !channels.some((c) => c.id === channelId) ||
        wanted.some((w) => w.key === k)
      )
        continue;
      try {
        const live = await getPost(apiKey, entry.id);
        if (live.status !== "draft" && live.dueAt)
          scheduled.push({ channelId, order, at: new Date(live.dueAt) });
      } catch (error) {
        if (entry.kind === "at" && entry.dueAt) {
          console.log(
            `! ${k}: couldn't read it from Buffer (${(error as Error).message}); using the ledger's time.`,
          );
          scheduled.push({ channelId, order, at: new Date(entry.dueAt) });
        }
      }
    }
    let launch: Date | null = null;
    if (first) {
      launch = new Date(first);
      const problem = launchProblem(channels, launch);
      if (problem) fail(`--first: ${problem}`);
    } else if (wanted.some((w) => w.order === 0)) {
      launch = nextFreeLaunch(channels, time, new Date());
    }
    let plan: Map<string, Date>;
    try {
      plan = planSchedule(wanted, channels, launch, gap, time, scheduled);
    } catch (error) {
      return fail((error as Error).message);
    }
    const rows = ours
      .map((job) => ({ job, at: plan.get(jobKey(job))! }))
      .sort((a, b) => a.at.getTime() - b.at.getTime());
    for (const { job, at } of rows)
      console.log(`${melbourneTime(at).padEnd(34)} ${job.service.padEnd(10)} ${job.post.id}`);
    if (!flag("yes")) {
      console.log("\nMelbourne time. Nothing changed; add --yes to schedule these.");
      return;
    }
    for (const { job, at } of rows) {
      const name = `${job.post.id} → ${job.service}`;
      try {
        // Times only: the draft keeps the text and images a person approved.
        const post = await editPost(apiKey, {
          id: idOf(job),
          schedulingType: "automatic",
          mode: "customScheduled",
          dueAt: at.toISOString(),
          saveToDraft: false,
        });
        // What `sync` last read from Buffer (a draft status, an old error) no longer holds.
        let moved = false;
        await change(st, set.slug, (l) => {
          const entry = l[jobKey(job)];
          moved = !isSent(entry) || entry.id !== idOf(job);
          if (!isSent(entry) || moved) return false;
          const {
            status: _status,
            sentAt: _sentAt,
            error: _error,
            syncedAt: _syncedAt,
            ...kept
          } = entry;
          const timed: SentEntry = { ...kept, kind: "at", dueAt: at.toISOString() };
          l[jobKey(job)] = timed;
          return true;
        });
        console.log(`✓ ${name}: ${post.status}, ${melbourneTime(at)}`);
        if (moved)
          console.log(
            `  ! The ledger's entry for ${jobKey(job)} changed while this ran, so its time wasn't recorded. Run pnpm social:buffer sync ${set.slug}.`,
          );
      } catch (error) {
        console.error(`✗ ${name}: ${(error as Error).message}`);
        process.exitCode = 1;
      }
    }
  }

  /** Read-only: every organisation, and the channels of the chosen one (or of each, when none is chosen). */
  async function listChannels() {
    const apiKey = key();
    const orgs = await getOrganizations(apiKey);
    const wanted = value("org") ?? envValue(["BUFFER_ORG_ID"], env);
    console.log("Organisations:");
    orgs.forEach((o) => console.log(`  ${o.id}  ${o.name}${o.id === wanted ? "  (chosen)" : ""}`));
    for (const org of orgs.filter((o) => !wanted || o.id === wanted)) {
      console.log(`\nChannels in ${org.name}:`);
      const channels = await getChannels(apiKey, org.id);
      if (!channels.length) console.log("  none");
      channels.forEach((c) =>
        console.log(
          `  ${c.id}  ${c.service.padEnd(10)} ${c.name}${c.isLocked ? "  LOCKED" : ""}${c.isDisconnected ? "  DISCONNECTED" : ""}`,
        ),
      );
    }
  }

  /** A change's value for printing: times in Melbourne, a missing value as a dash. */
  function shown(field: SyncField, v: string | undefined): string {
    if (v === undefined) return "—";
    return (field === "dueAt" || field === "sentAt" || field === "gone") &&
      Number.isFinite(Date.parse(v))
      ? melbourneTime(new Date(v))
      : v;
  }

  /**
   * Read-only towards Buffer: bring each ledger into step with it (`src/lib/buffer/sync.ts`).
   * Asks Buffer first, then merges the answers into the ledger as it is at write time, so a
   * send that lands meanwhile isn't overwritten. Prints a line per changed entry and a summary
   * per set; writes a ledger only when something in it changed.
   */
  async function sync() {
    const target = words[1] ?? fail("Name a set, or `all`.");
    const legacy = legacyDir ? legacyLedgers(legacyDir) : [];
    if (target === "all" && legacy.length)
      fail(
        `Ledgers from before the shared store: ${legacy.map((s) => rel(legacyLedgerFile(s, legacyDir!))).join(", ")}. Import each first, with pnpm social:buffer ledger import <set>.`,
      );
    if (target !== "all") {
      if (!/^[a-z0-9-]+$/.test(target)) fail(`Not a set slug: ${target}`);
      noLegacy(target);
    }
    const st = store();
    const slugs = target === "all" ? await st.list() : [target];
    if (!slugs.length) return console.log("No ledgers yet: nothing has gone to Buffer.");
    let apiKey: string | undefined;
    for (const slug of slugs) {
      const ledger = await readShared(st, slug);
      if (!Object.keys(ledger).length) {
        if (target === "all") continue;
        fail(`No ledger for ${slug}: nothing of it has gone to Buffer.`);
      }
      apiKey ??= key();
      const asked = await lookUp(ledger, (id) => getLivePost(apiKey!, id));
      let result: SyncResult | undefined;
      await change(st, slug, (l) => {
        result = applyLookups(l, asked, new Date());
        Object.assign(l, result.ledger);
        return result.changed.length > 0;
      });
      if (!result) continue;
      console.log(`\n── ${slug}`);
      for (const { key: k, entry, changes } of result.changed) {
        const what = changes.map((c) =>
          c.field === "gone"
            ? "gone from Buffer"
            : `${c.field} ${shown(c.field, c.from)} → ${shown(c.field, c.to)}`,
        );
        console.log(`  ${k}${entry.service ? ` (${entry.service})` : ""}: ${what.join("; ")}`);
      }
      for (const { key: k, message } of result.failures) {
        console.error(`  ✗ ${k}: ${message}`);
        process.exitCode = 1;
      }
      const parts = [`${result.changed.length} changed`, `${result.unchanged.length} unchanged`];
      if (result.skipped.length) parts.push(`${result.skipped.length} gone earlier`);
      if (result.claimed.length) parts.push(`${result.claimed.length} being sent (not looked up)`);
      if (result.failures.length) parts.push(`${result.failures.length} not read`);
      console.log(
        `  ${parts.join(", ")}. ${result.changed.length ? "Wrote the ledger." : "Ledger unchanged."}`,
      );
    }
  }

  /**
   * Remove the claims of interrupted sends (older than 15 minutes, no Buffer post) on a post,
   * or every post, of a set, optionally one network only. Only after a person has checked
   * Buffer: if Buffer did get the post, sending again duplicates it, so record it instead with
   * `--buffer-id <id>` (one post on one network). Claims younger than 15 minutes are left alone.
   */
  async function release() {
    const slug =
      words[1] ??
      fail("Usage: pnpm social:buffer release <set> <post|all> [service] [--buffer-id <id>]");
    const spec =
      SETS.find((s) => s.slug === slug) ??
      fail(`Unknown set ${slug}. Sets: ${SETS.map((s) => s.slug).join(", ")}`);
    const postId = words[2] ?? fail("Name a post, or `all`.");
    const service = words[3];
    const bufferId = value("buffer-id");
    if (bufferId !== undefined && (postId === "all" || !service || !bufferId.trim()))
      fail(
        "--buffer-id records one post on one network: name the post and the service, and give Buffer's post id.",
      );
    noLegacy(slug);
    const st = store();
    const postOf = (k: string) => k.slice(0, k.lastIndexOf("/"));
    const picks = (l: Ledger) => (k: string) =>
      (postId === "all" || postOf(k) === postId) && (!service || l[k]?.service === service);
    const now = new Date();
    if (bufferId !== undefined) {
      let done: { key: string; by: string } | string | undefined;
      let already: string | undefined;
      await change(st, slug, (l) => {
        // Already recorded (this command ran before and lost its reply): nothing to do.
        already = Object.keys(l).find(
          (k) => picks(l)(k) && isSent(l[k]) && l[k].id === bufferId.trim() && !l[k].claim,
        );
        if (already) return false;
        const stale = Object.entries(l).filter(
          ([k, e]) => picks(l)(k) && e.claim && claimState(e.claim, now) === "interrupted",
        );
        if (stale.length !== 1) {
          done = stale.length
            ? `${stale.length} interrupted sends match; name one post and one service.`
            : `No interrupted send for ${postId} on ${service}.`;
          return false;
        }
        const [k, entry] = stale[0]!;
        const outcome = finishClaim(l, k, entry.claim!.token, {
          id: bufferId.trim(),
          kind: "draft",
          service: service as Service,
          at: now.toISOString(),
        });
        done = { key: k, by: entry.claim!.by };
        return finishChanged(outcome);
      });
      if (already)
        return console.log(
          `Buffer post ${bufferId.trim()} is already recorded for ${already}. Run pnpm social:buffer sync ${slug} to read its status and time from Buffer.`,
        );
      if (typeof done === "string" || !done) fail(done ?? "Nothing recorded.");
      console.log(
        `Recorded Buffer post ${bufferId.trim()} for ${done.key} (the send ${done.by} started). Run pnpm social:buffer sync ${slug} to read its status and time from Buffer.`,
      );
      return;
    }
    let result: ReturnType<typeof releaseStale> | undefined;
    let services: Record<string, string | undefined> = {};
    await change(st, slug, (l) => {
      services = Object.fromEntries(Object.entries(l).map(([k, e]) => [k, e.service]));
      result = releaseStale(l, picks(l), now);
      return result.released.length > 0;
    });
    for (const { key: k, claim } of result?.released ?? [])
      console.log(
        `Released ${k}${services[k] ? ` (${services[k]})` : ""}: claimed by ${claim.by}, ${since(claim.at)}, with no Buffer post recorded.`,
      );
    for (const { key: k, claim } of result?.active ?? [])
      console.log(
        `Not released ${k}: ${claim.by} has been sending it since ${since(claim.at)}, less than 15 minutes ago.`,
      );
    if (!result?.released.length && !result?.active.length)
      console.log(
        `No interrupted sends for ${spec.title}${postId === "all" ? "" : `, post ${postId}`}${service ? ` on ${service}` : ""}.`,
      );
  }

  /** `ledger show <set>`, `ledger list`, `ledger import <set>`. */
  async function ledgerCommand() {
    const sub = words[1];
    const st = store();
    if (sub === "list") {
      const slugs = await st.list();
      console.log(slugs.length ? slugs.join("\n") : "No ledgers yet: nothing has gone to Buffer.");
      const legacy = legacyDir ? legacyLedgers(legacyDir) : [];
      if (legacy.length)
        console.log(
          `\nNot imported yet: ${legacy.map((s) => rel(legacyLedgerFile(s, legacyDir!))).join(", ")}`,
        );
      return;
    }
    const slug =
      words[2] ?? fail(`Usage: pnpm social:buffer ledger show <set> | import <set> [--merge]`);
    if (!/^[a-z0-9-]+$/.test(slug)) fail(`Not a set slug: ${slug}`);
    if (sub === "show") {
      process.stdout.write(serialiseLedger(await readShared(st, slug)));
      return;
    }
    if (sub === "import") {
      if (!legacyDir)
        fail("This studio's ledgers are files in the repo: there is nothing to import.");
      const file = legacyLedgerFile(slug, legacyDir);
      if (!existsSync(file)) fail(`No ${rel(file)} to import.`);
      const { outcome, added, kept, renamed } = await importLegacy(st, slug, file, {
        merge: flag("merge"),
      });
      snapshot(slug, (await st.read(slug)).ledger);
      const entries = (n: number) => `${n} entr${n === 1 ? "y" : "ies"}`;
      const what =
        outcome === "created"
          ? `Imported ${entries(added.length)} into the shared ledger for ${slug}`
          : outcome === "same"
            ? `The shared ledger for ${slug} already holds exactly this file's entries`
            : `Merged ${entries(added.length)} into the shared ledger for ${slug}${kept.length ? `; kept the store's entry for ${kept.join(", ")}` : ""}`;
      console.log(`${what}, and renamed the file to ${rel(renamed)}.`);
      return;
    }
    fail("Usage: pnpm social:buffer ledger show <set> | list | import <set> [--merge]");
  }

  async function main() {
    if (words[0] === "channels") await listChannels();
    else if (words[0] === "sync") await sync();
    else if (words[0] === "plan") {
      // Plan reads no ledger, so it needs no ledger token.
      const picked = chosen(words[1], words[2]);
      if (!printPlan(picked)) process.exitCode = 1;
      if (legacyDir && existsSync(legacyLedgerFile(picked.set.slug, legacyDir)))
        console.log(
          `\n! ${rel(legacyLedgerFile(picked.set.slug, legacyDir))} is a ledger from before the shared store. Import it (pnpm social:buffer ledger import ${picked.set.slug}) before sending.`,
        );
    } else if (words[0] === "send" || words[0] === "update") await send(words[0] === "update");
    else if (words[0] === "schedule") await schedule();
    else if (words[0] === "release") await release();
    else if (words[0] === "ledger") await ledgerCommand();
    else
      fail(
        "Usage: pnpm social:buffer channels | plan <set> [post] | send|update <set> <post|all> | schedule <set> [post] | sync <set|all> | release <set> <post|all> [service] [--buffer-id <id>] | ledger show|list|import",
      );
  }

  try {
    await main();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
