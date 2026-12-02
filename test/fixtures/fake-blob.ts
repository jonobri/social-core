/**
 * A stand-in for the parts of `@vercel/blob` 2.9 the ledger store uses, with Blob's rules:
 *
 * - `put` with `ifMatch` fails with Blob's precondition error unless the stored ETag matches;
 *   without `ifMatch` or `allowOverwrite` it fails if the file exists (Blob's plain
 *   "already exists" error, which has no class of its own). An empty `ifMatch` counts as
 *   none, as in the SDK, which then sends no precondition. Every write gets a new ETag.
 * - `get` returns null for a missing file. Unless `useCache: false`, it answers from a CDN
 *   copy taken at the first read, so a reader that keeps the cache misses later writes.
 * - Both refuse anything but `access: "private"`, as the private store does.
 * - `list` pages two files at a time.
 *
 * `hooks.beforePut` runs before a write lands (to let another writer in first),
 * `hooks.lostResponse` makes a write land and then throw, as a dropped connection does,
 * `hooks.down` makes every call fail as an outage does, `hooks.hang` makes every call wait
 * until its `abortSignal` aborts (then reject with the abort reason, as `fetch` does),
 * `hooks.denied` answers 403 as a revoked token does, and `hooks.noEtag` sends files with an
 * empty ETag.
 */
import type { BlobApi } from "../../src/buffer/ledger.js";

class BlobPreconditionFailedError extends Error {
  constructor() {
    super("Vercel Blob: Precondition failed: ETag mismatch.");
  }
}

class BlobAccessError extends Error {
  constructor() {
    super("Vercel Blob: Access denied, please provide a valid token for this resource.");
  }
}

export interface FakeFile {
  body: string;
  etag: string;
  contentType: string;
}

export function fakeBlob() {
  const files = new Map<string, FakeFile>();
  const cdn = new Map<string, FakeFile>();
  let version = 0;
  const stats = { gets: 0, puts: 0, preconditionFailures: 0 };
  const hooks: {
    beforePut?: (pathname: string) => Promise<void> | void;
    lostResponse?: boolean;
    down?: boolean;
    hang?: boolean;
    denied?: boolean;
    noEtag?: boolean;
  } = {};

  const stream = (text: string) => new Response(text).body!;
  /** Fail or stall as the hooks say, before a call does anything. */
  const trouble = async (signal: AbortSignal | undefined) => {
    if (hooks.down)
      throw new Error(
        "Vercel Blob: The blob service is currently not available. Please try again.",
      );
    if (hooks.denied) throw new BlobAccessError();
    if (hooks.hang)
      await new Promise((_, reject) => {
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
  };

  const api: BlobApi = {
    async get(pathname, options) {
      stats.gets++;
      await trouble(options.abortSignal);
      if (options.access !== "private") throw new Error("Vercel Blob: Access denied");
      let file = files.get(pathname);
      if (options.useCache !== false && file) {
        if (!cdn.has(pathname)) cdn.set(pathname, file);
        file = cdn.get(pathname);
      }
      return file
        ? {
            statusCode: 200,
            stream: stream(file.body),
            blob: { etag: hooks.noEtag ? "" : file.etag },
          }
        : null;
    },
    async put(pathname, body, options) {
      stats.puts++;
      await trouble(options.abortSignal);
      if (options.access !== "private") throw new Error("Vercel Blob: Access denied");
      await hooks.beforePut?.(pathname);
      const current = files.get(pathname);
      if (options.ifMatch) {
        if (!current || current.etag !== options.ifMatch) {
          stats.preconditionFailures++;
          throw new BlobPreconditionFailedError();
        }
      } else if (current && !options.allowOverwrite) {
        throw new Error(
          "Vercel Blob: This blob already exists, use `allowOverwrite: true` if you want to overwrite it.",
        );
      }
      const file = { body, etag: `"e${++version}"`, contentType: options.contentType };
      files.set(pathname, file);
      if (hooks.lostResponse) {
        hooks.lostResponse = false;
        throw new Error("Vercel Blob: The request was aborted.");
      }
      return { etag: file.etag };
    },
    async list(options) {
      await trouble(options.abortSignal);
      const names = [...files.keys()].filter((p) => p.startsWith(options.prefix)).sort();
      const start = options.cursor ? Number(options.cursor) : 0;
      const page = names.slice(start, start + 2);
      const more = start + 2 < names.length;
      return {
        blobs: page.map((pathname) => ({ pathname })),
        hasMore: more,
        ...(more ? { cursor: String(start + 2) } : {}),
      };
    },
  };

  /** Write a file as another person would, behind the store's back. */
  const plant = (pathname: string, value: unknown) =>
    files.set(pathname, {
      body: JSON.stringify(value),
      etag: `"e${++version}"`,
      contentType: "application/json",
    });

  return { api, files, stats, hooks, plant };
}
