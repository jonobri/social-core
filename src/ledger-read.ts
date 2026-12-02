/**
 * How the studio's pages read the Buffer ledgers (`buffer/ledger.ts`) without slowing down
 * or overstating what they know:
 *
 * - At most one store read per ledger every 30 seconds (`FRESH_MS`), shared by every
 *   request; a read already under way is shared too. So a page load reads each ledger at
 *   most once, and usually not at all.
 * - After each successful read, the ledger is saved to the studio's snapshot folder.
 * - With no ledger token, a token for another store, or when the store can't
 *   be reached, a page gets that saved copy, marked with when it was read and why the store
 *   wasn't (`snapshot`). With no copy either, it gets `none`: the page can't tell what has
 *   been sent. A token for another store is never read, because it would answer that every
 *   set is unsent and overwrite the saved copy with that.
 * - A legacy `<legacyDir>/<slug>.buffer.json` not yet imported wins over the store, so a set
 *   sent before the shared store never shows as unsent (`legacy`).
 */
import { existsSync, readFileSync } from "node:fs";
import type { EnvSources } from "./buffer/env.js";
import {
  blobLedgerStore,
  ledgerToken,
  ledgerTokenProblem,
  legacyLedgerFile,
  parseLedger,
  readSnapshot,
  saveSnapshot,
  type BlobLedgerConfig,
  type LedgerStore,
} from "./buffer/ledger.js";
import type { Ledger } from "./buffer/types.js";

export type LedgerView =
  | { source: "store"; ledger: Ledger; readAt: string }
  | { source: "snapshot"; ledger: Ledger; readAt: string; why: string }
  | { source: "legacy"; ledger: Ledger; file: string }
  | { source: "none"; why: string };

export const FRESH_MS = 30_000;
/** A page waits this long for the store before using the saved copy. */
export const STORE_TIMEOUT_MS = 4_000;

export interface ReaderOptions {
  /** The store, or undefined when there is no token. Asked on each read that misses the cache; throws when the token can't be used, with the reason. */
  store: () => LedgerStore | undefined;
  /** Why there is no store, for the page. */
  noStore?: string;
  snapshotDir: string;
  /** A legacy ledger file for the set, if the studio has them. */
  legacyFile?: (slug: string) => string;
  freshMs?: number;
  now?: () => number;
}

export function createLedgerReader(options: ReaderOptions) {
  const fresh = options.freshMs ?? FRESH_MS;
  const now = options.now ?? Date.now;
  const dir = options.snapshotDir;
  const legacy = options.legacyFile;
  const cache = new Map<string, { at: number; view: LedgerView }>();
  const running = new Map<string, Promise<LedgerView>>();

  const fallback = (slug: string, why: string): LedgerView => {
    const saved = readSnapshot(slug, dir);
    return saved
      ? { source: "snapshot", ledger: saved.ledger, readAt: saved.readAt, why }
      : { source: "none", why };
  };

  async function load(slug: string): Promise<LedgerView> {
    const file = legacy?.(slug);
    if (file && existsSync(file)) {
      try {
        return { source: "legacy", ledger: parseLedger(readFileSync(file, "utf8"), file), file };
      } catch (error) {
        return { source: "none", why: (error as Error).message };
      }
    }
    let store: LedgerStore | undefined;
    try {
      store = options.store();
    } catch (error) {
      return fallback(slug, error instanceof Error ? error.message : String(error));
    }
    if (!store) return fallback(slug, options.noStore ?? "there is no ledger token");
    try {
      const { ledger } = await store.read(slug);
      const readAt = new Date(now());
      try {
        saveSnapshot(slug, ledger, readAt, dir);
      } catch {
        // The page still has the ledger; only the fallback copy is missed.
      }
      return { source: "store", ledger, readAt: readAt.toISOString() };
    } catch (error) {
      return fallback(slug, error instanceof Error ? error.message : String(error));
    }
  }

  return {
    /** The set's ledger as the page should show it. */
    get(slug: string): Promise<LedgerView> {
      const hit = cache.get(slug);
      if (hit && now() - hit.at < fresh) return Promise.resolve(hit.view);
      const pending = running.get(slug);
      if (pending) return pending;
      const started = load(slug)
        .then((view) => {
          cache.set(slug, { at: now(), view });
          return view;
        })
        .finally(() => running.delete(slug));
      running.set(slug, started);
      return started;
    },
  };
}

/** A studio's reader over its Blob ledger store: the token from the environment or `.env.local`, used once it is known to open the store. */
export function blobLedgerReader(config: BlobLedgerConfig, sources: EnvSources = {}) {
  return createLedgerReader({
    store: () => {
      const token = ledgerToken(config, sources);
      if (!token) return undefined;
      const problem = ledgerTokenProblem(config, token);
      if (problem) throw new Error(problem);
      return blobLedgerStore(token, {
        timeoutMs: STORE_TIMEOUT_MS,
        tokenHelp: { name: config.tokenName, help: config.help },
      });
    },
    noStore: `there is no ${config.tokenName} in .env.local or the environment`,
    snapshotDir: config.snapshotDir,
    ...(config.legacyDir
      ? { legacyFile: (slug: string) => legacyLedgerFile(slug, config.legacyDir!) }
      : {}),
  });
}
