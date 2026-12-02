/**
 * Public hosting for the files Buffer posts. Buffer has no upload endpoint: it fetches each
 * image (and LinkedIn's PDF) by URL when the post goes out, so the file must be on a public
 * https URL that stays up until then.
 *
 * - Vercel Blob, with `BLOB_READ_WRITE_TOKEN`: files land on `<store>.public.blob.vercel-storage.com`
 *   under `social/<set>/`.
 * - A Sanity project's asset store, with `SANITY_API_WRITE_TOKEN`, when the studio's
 *   `HostConfig` names one: files land on cdn.sanity.io.
 *
 * The studio's `HostConfig.default` picks one; `SOCIAL_HOST=blob|sanity` overrides it, and a
 * studio with Sanity switches to Blob when `BLOB_READ_WRITE_TOKEN` is set.
 * `@vercel/blob` is imported only when Blob is used.
 *
 * Names carry a hash of the contents, so a re-rendered card gets a new URL and an unchanged
 * one keeps its old URL. Tokens come from the environment, then `.env.local` (`env.ts`),
 * and are never printed: errors name the variable, not its value.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { defaultEnvFile, envValue, tokenStoreId, type EnvSources } from "./env.js";

export type Host = "sanity" | "blob";
export type UploadType = "image/jpeg" | "application/pdf";

/** Where a studio's cards are hosted for Buffer. */
export interface HostConfig {
  /** The host when nothing overrides it. */
  default: Host;
  /** A Sanity project's asset store; files are named `<filePrefix>-<set>-<file>`. */
  sanity?: { project: string; dataset: string; filePrefix: string };
  /** A private Blob store that must never be used for public card hosting (the ledger's), by id. */
  forbidStoreId?: string;
  /** What to say when `BLOB_READ_WRITE_TOKEN` opens that store. */
  forbidHelp?: string;
}

export interface Upload {
  /** The set's slug. */
  slug: string;
  /** The local file name, e.g. "01-cover-feed.jpg" or "launch-linkedin.pdf". */
  file: string;
  bytes: Buffer;
  contentType: UploadType;
}

export interface HostOptions extends EnvSources {
  fetch?: typeof fetch;
  /** Stands in for `@vercel/blob`'s `put` in tests. */
  put?: (
    pathname: string,
    body: Buffer,
    options: { access: "public"; contentType: string; allowOverwrite: boolean; token: string },
  ) => Promise<{ url: string }>;
}

/** Which host an upload goes to. */
export function hostChoice(config: HostConfig, sources: EnvSources = {}): Host {
  const blob = envValue(["BLOB_READ_WRITE_TOKEN"], sources);
  // The ledger store is private: public card uploads don't belong in it.
  if (blob && config.forbidStoreId && tokenStoreId(blob) === config.forbidStoreId)
    throw new Error(
      config.forbidHelp ??
        `BLOB_READ_WRITE_TOKEN opens a private store that isn't for card hosting. Remove it from ${sources.envFile ?? defaultEnvFile()}.`,
    );
  const wanted = envValue(["SOCIAL_HOST"], sources)?.toLowerCase();
  if (wanted === "blob") return "blob";
  if (wanted === "sanity") {
    if (!config.sanity)
      throw new Error(
        "SOCIAL_HOST=sanity, but this studio has no Sanity project to host cards in.",
      );
    return "sanity";
  }
  if (wanted) throw new Error(`SOCIAL_HOST must be "sanity" or "blob" (got "${wanted}").`);
  if (!config.sanity) return "blob";
  return blob ? "blob" : config.default;
}

/** `<name>-<12 hex of sha256><ext>`: a content-hash name, so links never change under a post. */
export function hashedName(file: string, bytes: Buffer): string {
  const { name, ext } = path.parse(file);
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  return `${name}-${hash}${ext}`;
}

/** The URL is https on the host we uploaded to, or this throws. */
export function checkHosted(url: unknown, host: Host, sanity?: HostConfig["sanity"]): string {
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new Error(`The ${host} upload returned no usable URL.`);
  }
  const ok =
    parsed.protocol === "https:" &&
    (host === "sanity"
      ? Boolean(sanity) &&
        parsed.hostname === "cdn.sanity.io" &&
        parsed.pathname.includes(`/${sanity!.project}/${sanity!.dataset}/`)
      : parsed.hostname.endsWith(".public.blob.vercel-storage.com"));
  if (!ok)
    throw new Error(
      `The ${host} upload returned ${parsed.origin}${parsed.pathname}, which is not a public https URL on the expected host.`,
    );
  return parsed.href;
}

const missing = (name: string, why: string, sources: EnvSources) =>
  new Error(
    `No ${name}: ${why} Add ${name}=… to ${sources.envFile ?? defaultEnvFile()} (gitignored), or set it in the environment.`,
  );

/** Upload one file and return its public https URL. */
export async function uploadPublic(
  config: HostConfig,
  upload: Upload,
  options: HostOptions = {},
): Promise<string> {
  const host = hostChoice(config, options);
  const name = hashedName(upload.file, upload.bytes);
  if (host === "blob") {
    const token = envValue(["BLOB_READ_WRITE_TOKEN"], options);
    if (!token)
      throw missing(
        "BLOB_READ_WRITE_TOKEN",
        "hosting cards on Vercel Blob needs a read-write token for a public store.",
        options,
      );
    const put = options.put ?? (await import("@vercel/blob")).put;
    const blob = await put(`social/${upload.slug}/${name}`, upload.bytes, {
      access: "public",
      contentType: upload.contentType,
      allowOverwrite: true,
      token,
    });
    return checkHosted(blob.url, "blob");
  }
  const sanity = config.sanity!;
  const token = envValue(["SANITY_API_WRITE_TOKEN"], options);
  if (!token)
    throw missing(
      "SANITY_API_WRITE_TOKEN",
      "cards are hosted on Sanity's asset CDN unless SOCIAL_HOST=blob.",
      options,
    );
  const kind = upload.contentType === "image/jpeg" ? "images" : "files";
  const filename = `${sanity.filePrefix}-${upload.slug}-${name}`;
  const api = `https://${sanity.project}.api.sanity.io/v2024-01-01/assets`;
  const res = await (options.fetch ?? fetch)(
    `${api}/${kind}/${sanity.dataset}?filename=${encodeURIComponent(filename)}`,
    {
      method: "POST",
      headers: { "Content-Type": upload.contentType, Authorization: `Bearer ${token}` },
      body: new Uint8Array(upload.bytes),
    },
  );
  const body = (await res.json().catch(() => null)) as {
    document?: { url?: string };
    message?: string;
    error?: { description?: string };
  } | null;
  if (!res.ok)
    throw new Error(
      `Sanity ${res.status} uploading ${upload.file}: ${body?.message ?? body?.error?.description ?? "no message"}`,
    );
  return checkHosted(body?.document?.url, "sanity", sanity);
}
