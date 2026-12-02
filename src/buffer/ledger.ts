/**
 * The ledger: what has gone to Buffer for a set (`Ledger` in `types.ts`). Two stores, one
 * interface (`LedgerStore`):
 *
 * - `blobLedgerStore`: one JSON file per set, `ledger/<slug>.json`, in a private Vercel Blob
 *   store. There is one copy for everyone, so two people running `social:buffer` from their
 *   own clones see the same ledger and can't post the same job twice. YIMBY Melbourne's.
 * - `fileLedgerStore`: one committed JSON file per set, `<dir>/<slug>.buffer.json`. The
 *   ledger travels with the repo; two people sending at once from different clones are not
 *   protected. Inflection Points'.
 *
 * Both read a ledger with a version tag (Blob's ETag, or a hash of the file), and write it
 * back only if the tag still matches (or, for a first write, only if there is no ledger yet).
 *
 * - `updateLedger`: read, change, write; on a conflict, read again and re-apply the change,
 *   so concurrent writers merge rather than overwrite each other.
 * - Legacy files: a `<legacyDir>/<slug>.buffer.json` from before a Blob store.
 *   `social:buffer` refuses the set until `ledger import` copies it in, or merges it with
 *   `--merge` (`importLegacy`).
 * - Snapshots: `<snapshotDir>/<slug>.json` (gitignored), the last Blob ledger read or written
 *   on this machine, which the studio shows, marked as possibly out of date, when the store
 *   can't be read.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { envValue, tokenStoreId, type EnvSources } from "./env.js";
import type { Ledger } from "./types.js";

/** A studio's private Blob ledger store, and how to tell people to get its token. */
export interface BlobLedgerConfig {
  kind: "blob";
  /** The variable holding the store's read-write token, e.g. `SOCIAL_LEDGER_BLOB_TOKEN`. Never `BLOB_READ_WRITE_TOKEN`, which is for card hosting. */
  tokenName: string;
  /** The store's id: a token for any other store is refused, because it would read every ledger as empty. */
  storeId: string;
  /** The store's name, for messages. */
  storeName: string;
  /** Where a person gets the token, for error messages. Never includes the token. */
  help: string;
  /** Ledger files from before the store, `<legacyDir>/<slug>.buffer.json`, to import. */
  legacyDir?: string;
  /** Where the last ledger read or written on this machine is kept (gitignored). */
  snapshotDir: string;
}

/** A studio whose ledgers are committed JSON files, `<dir>/<slug>.buffer.json`. */
export interface FileLedgerConfig {
  kind: "file";
  dir: string;
}

export type LedgerConfig = BlobLedgerConfig | FileLedgerConfig;

/** The Blob ledger token, from the environment or `.env.local`. */
export const ledgerToken = (
  config: BlobLedgerConfig,
  sources: EnvSources = {},
): string | undefined => envValue([config.tokenName], sources);

/**
 * Why `token` can't be the ledger token, or undefined when it opens the ledger store. A
 * token for another private store would read every ledger as missing, so every set would
 * look unsent and `send` would post again. Never includes any part of the token.
 */
export function ledgerTokenProblem(config: BlobLedgerConfig, token: string): string | undefined {
  if (tokenStoreId(token) === config.storeId) return undefined;
  return `${config.tokenName} isn't the token of the ${config.storeName} store (it opens another Blob store, or isn't a Blob read-write token), so the shared ledger wasn't read. ${config.help}`;
}

export const LEDGER_PREFIX = "ledger/";
export const ledgerPath = (slug: string) => `${LEDGER_PREFIX}${slug}.json`;

/** The ledger changed in the store since it was read, or a first write found a file already there. */
export class LedgerConflict extends Error {
  constructor(
    readonly slug: string,
    options?: { cause?: unknown },
  ) {
    super(`Someone else changed the ledger for ${slug} at the same moment.`, options);
    this.name = "LedgerConflict";
  }
}

export interface LedgerRead {
  ledger: Ledger;
  /** The stored file's ETag; undefined when the set has no ledger yet. */
  etag: string | undefined;
}

export interface LedgerStore {
  /** The set's ledger, `{}` with no ETag when it has none. */
  read(slug: string): Promise<LedgerRead>;
  /**
   * Write the set's ledger if the stored ETag is still `etag`, or, when `etag` is undefined,
   * only if the set has no ledger yet. Returns the new ETag. Throws `LedgerConflict` otherwise.
   */
  write(slug: string, ledger: Ledger, etag: string | undefined): Promise<string>;
  /** Every set slug with a ledger in the store. */
  list(): Promise<string[]>;
}

/** The parts of `@vercel/blob` 2.9 the store uses, so tests can stand in for Blob. */
export interface BlobApi {
  get(
    pathname: string,
    options: { access: "private"; useCache: false; token: string; abortSignal?: AbortSignal },
  ): Promise<{
    statusCode: number;
    stream: ReadableStream<Uint8Array> | null;
    blob: { etag: string };
  } | null>;
  put(
    pathname: string,
    body: string,
    options: {
      access: "private";
      contentType: "application/json";
      addRandomSuffix: false;
      allowOverwrite: boolean;
      ifMatch?: string;
      cacheControlMaxAge: number;
      token: string;
      abortSignal?: AbortSignal;
    },
  ): Promise<{ etag: string }>;
  list(options: {
    prefix: string;
    token: string;
    cursor?: string;
    abortSignal?: AbortSignal;
  }): Promise<{ blobs: { pathname: string }[]; cursor?: string; hasMore: boolean }>;
}

/** A ledger file's text, or an error naming the set. */
export function parseLedger(text: string, where: string): Ledger {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`The ledger for ${where} isn't valid JSON.`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`The ledger for ${where} isn't a JSON object.`);
  return value as Ledger;
}

export const serialiseLedger = (ledger: Ledger) => `${JSON.stringify(ledger, null, 2)}\n`;

/** `@vercel/blob`'s precondition error (an `ifMatch` that no longer matches). Its class sets no `name`, so the constructor's is read. */
const isPreconditionFailed = (error: unknown) =>
  error instanceof Error &&
  (error.name === "BlobPreconditionFailedError" ||
    error.constructor.name === "BlobPreconditionFailedError");

/** A Blob error that means the token is wrong, revoked or for another store, as opposed to Blob being down. */
const isAccessError = (error: unknown) =>
  error instanceof Error &&
  (error.name === "BlobAccessError" ||
    error.constructor.name === "BlobAccessError" ||
    /\b40[13]\b|forbidden|unauthori[sz]ed|access denied|invalid token|store id/i.test(
      error.message,
    ));

/** A failed Blob call as the person should read it: what failed, Blob's own words, and, when the token looks wrong, how to fix it. Never the token. */
export class LedgerStoreError extends Error {
  constructor(
    what: string,
    cause: unknown,
    token: { name: string; help: string } = { name: "the ledger token", help: "" },
  ) {
    const why = cause instanceof Error ? cause.message : String(cause);
    const fix = isAccessError(cause) ? ` ${token.name} looks wrong or revoked. ${token.help}` : "";
    super(
      `Vercel Blob couldn't ${what} (store opened by ${token.name}): ${why.replace(/\.$/, "")}.${fix}`,
      { cause },
    );
    this.name = "LedgerStoreError";
  }
}

export interface BlobStoreOptions {
  /** Stands in for `@vercel/blob` in tests. */
  blob?: BlobApi;
  /** The token's variable name and where to get it, for the message when the token looks wrong. */
  tokenHelp?: { name: string; help: string };
  /**
   * Give up on each read, write or list after this long: the call is aborted and rejects.
   * The studio's pages use a few seconds, the CLI about a minute. Default: no limit.
   */
  timeoutMs?: number;
}

/**
 * The ledger store on Vercel Blob: private files, `application/json`, no random suffix,
 * read past the CDN cache (`useCache: false`), updated with `ifMatch` and created with
 * `allowOverwrite: false`. A failed write is a conflict when the stored file is no longer
 * the one this write expected; any other failure becomes a `LedgerStoreError`.
 */
export function blobLedgerStore(token: string, options: BlobStoreOptions = {}): LedgerStore {
  const api = async (): Promise<BlobApi> =>
    options.blob ?? ((await import("@vercel/blob")) as unknown as BlobApi);

  /**
   * Run one Blob call, under the deadline when there is one, and turn its failure into a
   * `LedgerStoreError` (a precondition failure passes through for `write`). The SDK retries a
   * failed call with a backoff of many seconds, and `AbortSignal.timeout`'s `TimeoutError`
   * doesn't stop those retries, so the deadline aborts with a plain `AbortError` (which
   * does) and rejects at once.
   */
  async function call<T>(
    what: string,
    run: (signal: { abortSignal?: AbortSignal }) => Promise<T>,
  ): Promise<T> {
    const ms = options.timeoutMs;
    const controller = ms === undefined ? undefined : new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = run(controller ? { abortSignal: controller.signal } : {});
    const deadline =
      controller &&
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`no answer within ${Math.round(ms! / 1000)} seconds`));
        }, ms);
      });
    // After the deadline the aborted call still rejects; nobody is waiting for it.
    if (deadline) attempt.catch(() => {});
    try {
      return await (deadline ? Promise.race([attempt, deadline]) : attempt);
    } catch (error) {
      if (isPreconditionFailed(error)) throw error;
      throw new LedgerStoreError(what, error, options.tokenHelp);
    } finally {
      clearTimeout(timer);
    }
  }

  async function read(slug: string): Promise<LedgerRead> {
    const blob = await api();
    const found = await call(`read the ledger for ${slug}`, async (signal) => {
      const got = await blob.get(ledgerPath(slug), {
        access: "private",
        useCache: false,
        token,
        ...signal,
      });
      if (!got) return null;
      return {
        statusCode: got.statusCode,
        etag: got.blob.etag,
        text: got.stream ? await new Response(got.stream).text() : null,
      };
    });
    if (!found) return { ledger: {}, etag: undefined };
    if (found.statusCode !== 200 || found.text === null)
      throw new Error(`Blob answered ${found.statusCode} for the ledger of ${slug}.`);
    // Without an ETag a later write couldn't be conditional (the SDK drops an empty ifMatch), so it could overwrite someone else's.
    if (!found.etag)
      throw new Error(
        `Blob sent the ledger for ${slug} without an ETag, so it can't be updated safely. Try again.`,
      );
    return { ledger: parseLedger(found.text, slug), etag: found.etag };
  }

  async function write(slug: string, ledger: Ledger, etag: string | undefined): Promise<string> {
    const blob = await api();
    const guard =
      etag === undefined ? { allowOverwrite: false } : { allowOverwrite: true, ifMatch: etag };
    try {
      const done = await call(`write the ledger for ${slug}`, (signal) =>
        blob.put(ledgerPath(slug), serialiseLedger(ledger), {
          access: "private",
          contentType: "application/json",
          addRandomSuffix: false,
          cacheControlMaxAge: 60,
          token,
          ...guard,
          ...signal,
        }),
      );
      return done.etag;
    } catch (error) {
      if (isPreconditionFailed(error)) throw new LedgerConflict(slug, { cause: error });
      // A create-only write fails when the file exists, with no error class of its own; a
      // write can also land and lose its reply. Look: a moved ETag means someone else's file.
      let now: LedgerRead;
      try {
        now = await read(slug);
      } catch {
        throw error;
      }
      if (now.etag !== etag) throw new LedgerConflict(slug, { cause: error });
      throw error;
    }
  }

  async function list(): Promise<string[]> {
    const blob = await api();
    const slugs: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await call("list the ledgers", (signal) =>
        blob.list({ prefix: LEDGER_PREFIX, token, ...(cursor ? { cursor } : {}), ...signal }),
      );
      for (const b of page.blobs) {
        const m = /^ledger\/([a-z0-9-]+)\.json$/.exec(b.pathname);
        if (m) slugs.push(m[1]!);
      }
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return slugs.sort();
  }

  return { read, write, list };
}

/** A committed ledger file: `<dir>/<slug>.buffer.json`. */
export const ledgerFile = (dir: string, slug: string) => path.join(dir, `${slug}.buffer.json`);

const textTag = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The ledger store as committed files, `<dir>/<slug>.buffer.json`. A ledger's tag is a hash
 * of its file, so a write still refuses to overwrite a file that changed since it was read
 * (by another command on this machine, or a pull). Writes go to a temporary file first, then
 * replace the ledger in one rename, so a crash never leaves half a file.
 */
export function fileLedgerStore(dir: string): LedgerStore {
  const current = (slug: string): { text: string; etag: string } | undefined => {
    const file = ledgerFile(dir, slug);
    if (!existsSync(file)) return undefined;
    const text = readFileSync(file, "utf8");
    return { text, etag: textTag(text) };
  };
  return {
    async read(slug) {
      const now = current(slug);
      return now
        ? { ledger: parseLedger(now.text, slug), etag: now.etag }
        : { ledger: {}, etag: undefined };
    },
    async write(slug, ledger, etag) {
      if (current(slug)?.etag !== etag) throw new LedgerConflict(slug);
      mkdirSync(dir, { recursive: true });
      const file = ledgerFile(dir, slug);
      const text = serialiseLedger(ledger);
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, text);
      renameSync(temp, file);
      return textTag(text);
    },
    async list() {
      return legacyLedgers(dir);
    },
  };
}

/** A set's committed ledger, read synchronously for a page; `{}` when it has none. */
export function readLedgerFile(dir: string, slug: string): Ledger {
  const file = ledgerFile(dir, slug);
  return existsSync(file) ? parseLedger(readFileSync(file, "utf8"), slug) : {};
}

export const LEDGER_ATTEMPTS = 5;

/**
 * Change one set's ledger in the store: read it, apply `change` to a copy, write it back
 * only if nobody wrote in between. On a conflict, read again and apply `change` again, up to
 * `attempts` times, so two people writing at once both land. `change` edits only the keys it
 * means to and returns whether it changed anything (false: nothing is written). It runs
 * once per attempt, so it must decide from the ledger it is given, not from an earlier read.
 * Returns the ledger as written (or as read, when nothing changed).
 */
export async function updateLedger(
  store: LedgerStore,
  slug: string,
  change: (ledger: Ledger) => boolean,
  attempts = LEDGER_ATTEMPTS,
): Promise<Ledger> {
  for (let attempt = 1; ; attempt++) {
    const { ledger, etag } = await store.read(slug);
    const next = structuredClone(ledger);
    if (!change(next)) return next;
    try {
      await store.write(slug, next, etag);
      return next;
    } catch (error) {
      if (!(error instanceof LedgerConflict)) throw error;
      if (attempt >= attempts)
        throw new Error(
          `The ledger for ${slug} kept changing under this write (${attempts} tries). Run the command again.`,
          { cause: error },
        );
      // A little jitter, so two writers that collided don't collide again in step.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 50 * attempt));
    }
  }
}

/* ------------------------------------------------------------ legacy files -- */

/** A ledger from before the shared store: `<dir>/<slug>.buffer.json`. */
export const legacyLedgerFile = (slug: string, dir: string) =>
  path.join(dir, `${slug}.buffer.json`);

/** Slugs with a legacy ledger file still to import. */
export const legacyLedgers = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".buffer.json"))
        .map((f) => f.slice(0, -".buffer.json".length))
        .sort()
    : [];

export interface Imported {
  /** `created`: the store had no ledger for the set. `same`: it already held exactly the file's entries. `merged`: `--merge` added the file's missing keys. */
  outcome: "created" | "same" | "merged";
  /** Keys the store gained from the file. */
  added: string[];
  /** Keys in both whose entries differ: the store's entry was kept. */
  kept: string[];
  renamed: string;
}

/**
 * Copy a legacy ledger file into the store, then rename the file to
 * `<slug>.buffer.json.imported` so nothing reads it again.
 *
 * - The store has no ledger for the set: the file is written, create-only.
 * - The store already holds exactly the file's entries (an import whose reply was lost, or
 *   one run on another clone): nothing is written, and the file is renamed.
 * - The store holds something else: nothing changes unless `merge` is set. With `merge`, the
 *   file's keys the store lacks are added (`updateLedger`); keys the store already has keep
 *   the store's entry, because the store is what everyone has been sending against.
 */
export async function importLegacy(
  store: LedgerStore,
  slug: string,
  file: string,
  options: { merge?: boolean } = {},
): Promise<Imported> {
  const legacy = parseLedger(readFileSync(file, "utf8"), file);
  const renamed = `${file}.imported`;
  const done = (result: Omit<Imported, "renamed">): Imported => {
    renameSync(file, renamed);
    return { ...result, renamed };
  };
  const compare = (stored: Ledger) => ({
    added: Object.keys(legacy).filter((k) => !(k in stored)),
    kept: Object.keys(legacy).filter(
      (k) => k in stored && !isDeepStrictEqual(stored[k], legacy[k]),
    ),
  });
  try {
    await store.write(slug, legacy, undefined);
    return done({ outcome: "created", added: Object.keys(legacy), kept: [] });
  } catch (error) {
    if (!(error instanceof LedgerConflict)) throw error;
  }
  const { ledger: stored } = await store.read(slug);
  if (isDeepStrictEqual(stored, legacy)) return done({ outcome: "same", added: [], kept: [] });
  if (!options.merge) {
    const { added, kept } = compare(stored);
    throw new Error(
      `The shared store already has a different ledger for ${slug} (${added.length} entr${added.length === 1 ? "y" : "ies"} only in ${path.basename(file)}, ${kept.length} that differ), so nothing was imported. Compare them (pnpm social:buffer ledger show ${slug}), then run pnpm social:buffer ledger import ${slug} --merge to add the file's missing entries; where both have an entry, the store's is kept.`,
    );
  }
  let result = { added: [] as string[], kept: [] as string[] };
  await updateLedger(store, slug, (l) => {
    result = compare(l);
    for (const k of result.added) l[k] = legacy[k]!;
    return result.added.length > 0;
  });
  return done({ outcome: "merged", ...result });
}

/* ---------------------------------------------------------------- snapshots -- */

export interface Snapshot {
  /** When the ledger was read from (or written to) the store (UTC). */
  readAt: string;
  ledger: Ledger;
}

/** Save the last ledger this machine read or wrote, for the studio to fall back on. */
export function saveSnapshot(slug: string, ledger: Ledger, readAt: Date, dir: string): void {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${slug}.json`);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(
    temp,
    `${JSON.stringify({ readAt: readAt.toISOString(), ledger } satisfies Snapshot, null, 2)}\n`,
  );
  renameSync(temp, file);
}

/** The saved snapshot, or undefined when there is none or it can't be read. */
export function readSnapshot(slug: string, dir: string): Snapshot | undefined {
  try {
    const value = JSON.parse(
      readFileSync(path.join(dir, `${slug}.json`), "utf8"),
    ) as Partial<Snapshot>;
    if (typeof value.readAt !== "string" || !value.ledger || typeof value.ledger !== "object")
      return undefined;
    return { readAt: value.readAt, ledger: value.ledger };
  } catch {
    return undefined;
  }
}
