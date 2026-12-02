import { describe, expect, it } from "vitest";
import { bufferKey, envValue, parseEnv } from "../src/buffer/env.js";
import {
  checkHosted,
  hashedName,
  hostChoice,
  uploadPublic,
  type HostConfig,
} from "../src/buffer/host.js";
import { ledgerToken, ledgerTokenProblem, type BlobLedgerConfig } from "../src/buffer/ledger.js";

// YIMBY Melbourne's settings: cards on Sanity, the ledger in a private Blob store.
const LEDGER_STORE_ID = "FUWzj3Fvb3NigVFQ";
const LEDGER: BlobLedgerConfig = {
  kind: "blob",
  tokenName: "SOCIAL_LEDGER_BLOB_TOKEN",
  storeId: LEDGER_STORE_ID,
  storeName: "ym-social-ledger",
  help: "Ask Jonathan for the token.",
  snapshotDir: "/tmp/never-written",
};
const YM: HostConfig = {
  default: "sanity",
  sanity: { project: "o9vy1q22", dataset: "production", filePrefix: "ym-social" },
  forbidStoreId: LEDGER_STORE_ID,
  forbidHelp:
    "BLOB_READ_WRITE_TOKEN is the ledger store's token. Remove that line from .env.local: the ledger token goes in SOCIAL_LEDGER_BLOB_TOKEN only, and BLOB_READ_WRITE_TOKEN is for a public card-hosting store.",
};
// Inflection Points': cards on Blob, no Sanity.
const IP: HostConfig = { default: "blob" };

describe("parseEnv", () => {
  it("reads quoted and unquoted values, and skips comments, blanks and export", () => {
    const text = [
      "# Buffer",
      "",
      "BUFFER_KEY=abc123",
      'QUOTED="has # hash"',
      "SINGLE='x y'",
      "INLINE=plain # comment",
      "export EXPORTED=yes",
      "  SPACED = padded  ",
      "not a line",
      'MULTI="a\\nb"',
    ].join("\n");
    expect(parseEnv(text)).toEqual({
      BUFFER_KEY: "abc123",
      QUOTED: "has # hash",
      SINGLE: "x y",
      INLINE: "plain",
      EXPORTED: "yes",
      SPACED: "padded",
      MULTI: "a\nb",
    });
  });

  it("handles Windows line endings", () => {
    expect(parseEnv("A=1\r\nB=2\r\n")).toEqual({ A: "1", B: "2" });
  });
});

describe("bufferKey", () => {
  it("takes BUFFER_API_KEY, then BUFFER_KEY, from the environment before the file", () => {
    expect(
      bufferKey({
        env: { BUFFER_API_KEY: "env-api", BUFFER_KEY: "env-key" },
        file: "BUFFER_API_KEY=file",
      }),
    ).toBe("env-api");
    expect(bufferKey({ env: { BUFFER_KEY: "env-key" }, file: "BUFFER_API_KEY=file" })).toBe(
      "env-key",
    );
    expect(bufferKey({ env: {}, file: "BUFFER_KEY=file-key" })).toBe("file-key");
    expect(bufferKey({ env: {}, file: "BUFFER_KEY=fallback\nBUFFER_API_KEY=preferred" })).toBe(
      "preferred",
    );
  });

  it("skips empty values", () => {
    expect(
      bufferKey({ env: { BUFFER_API_KEY: " " }, file: 'BUFFER_API_KEY=""\nBUFFER_KEY=real' }),
    ).toBe("real");
  });
});

describe("bufferKey with no key", () => {
  it("names both variables and .env.local", () => {
    expect(() => bufferKey({ env: {}, file: "# nothing" })).toThrow(
      /BUFFER_API_KEY=… \(or BUFFER_KEY=…\) to .*\.env\.local/,
    );
    expect(() => bufferKey({ env: {}, file: null })).toThrow(/No Buffer API key/);
  });
});

describe("envValue", () => {
  it("is undefined when no name is set anywhere", () => {
    expect(envValue(["A"], { env: {}, file: null })).toBeUndefined();
  });
});

describe("host", () => {
  const upload = {
    slug: "s",
    file: "01-cover-feed.jpg",
    bytes: Buffer.from("card"),
    contentType: "image/jpeg" as const,
  };

  it("uses Sanity unless a Blob token is set or SOCIAL_HOST says otherwise", () => {
    expect(hostChoice(YM, { env: {}, file: "SANITY_API_WRITE_TOKEN=t" })).toBe("sanity");
    expect(hostChoice(YM, { env: {}, file: "BLOB_READ_WRITE_TOKEN=t" })).toBe("blob");
    expect(
      hostChoice(YM, { env: { SOCIAL_HOST: "sanity" }, file: "BLOB_READ_WRITE_TOKEN=t" }),
    ).toBe("sanity");
    expect(hostChoice(YM, { env: { SOCIAL_HOST: "blob" }, file: null })).toBe("blob");
    expect(() => hostChoice(YM, { env: { SOCIAL_HOST: "s3" }, file: null })).toThrow(/SOCIAL_HOST/);
  });

  it("uses Blob for a studio with no Sanity project, and refuses SOCIAL_HOST=sanity there", () => {
    expect(hostChoice(IP, { env: {}, file: null })).toBe("blob");
    expect(hostChoice(IP, { env: { SOCIAL_HOST: "blob" }, file: null })).toBe("blob");
    expect(() => hostChoice(IP, { env: { SOCIAL_HOST: "sanity" }, file: null })).toThrow(
      /no Sanity project/,
    );
  });

  it("names files by their contents", () => {
    expect(hashedName("01-cover-feed.jpg", Buffer.from("a"))).toMatch(
      /^01-cover-feed-[0-9a-f]{12}\.jpg$/,
    );
    expect(hashedName("x.jpg", Buffer.from("a"))).not.toBe(hashedName("x.jpg", Buffer.from("b")));
  });

  it("accepts only https URLs on the expected host", () => {
    expect(
      checkHosted(
        "https://cdn.sanity.io/images/o9vy1q22/production/abc-1080x1350.jpg",
        "sanity",
        YM.sanity,
      ),
    ).toMatch(/^https:\/\/cdn\.sanity\.io\//);
    expect(() =>
      checkHosted("http://cdn.sanity.io/images/o9vy1q22/production/a.jpg", "sanity", YM.sanity),
    ).toThrow(/not a public https URL/);
    expect(() =>
      checkHosted("https://cdn.sanity.io/images/other/production/a.jpg", "sanity", YM.sanity),
    ).toThrow(/expected host/);
    expect(() => checkHosted("https://example.com/a.jpg", "blob")).toThrow(/expected host/);
    expect(
      checkHosted("https://abc.public.blob.vercel-storage.com/social/s/a.jpg", "blob"),
    ).toMatch(/^https:/);
    expect(() => checkHosted(undefined, "sanity")).toThrow(/no usable URL/);
  });

  it("names the missing token, and sends nothing without one", async () => {
    let called = false;
    const fetch = (async () => {
      called = true;
      return new Response("{}");
    }) as typeof globalThis.fetch;
    await expect(uploadPublic(YM, upload, { env: {}, file: null, fetch })).rejects.toThrow(
      /No SANITY_API_WRITE_TOKEN/,
    );
    await expect(
      uploadPublic(YM, upload, { env: { SOCIAL_HOST: "blob" }, file: null, fetch }),
    ).rejects.toThrow(/No BLOB_READ_WRITE_TOKEN/);
    expect(called).toBe(false);
  });

  it("posts a JPEG to Sanity's image assets with a hashed name and returns the CDN URL (stubbed, nothing uploaded)", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return Response.json({
        document: { url: "https://cdn.sanity.io/images/o9vy1q22/production/abc-1080x1350.jpg" },
      });
    }) as unknown as typeof globalThis.fetch;
    const url = await uploadPublic(YM, upload, {
      env: {},
      file: "SANITY_API_WRITE_TOKEN=tok",
      fetch,
    });
    expect(url).toBe("https://cdn.sanity.io/images/o9vy1q22/production/abc-1080x1350.jpg");
    expect(seen[0]!.url).toMatch(
      /^https:\/\/o9vy1q22\.api\.sanity\.io\/v2024-01-01\/assets\/images\/production\?filename=ym-social-s-01-cover-feed-[0-9a-f]{12}\.jpg$/,
    );
    expect(seen[0]!.init.headers).toMatchObject({ "Content-Type": "image/jpeg" });
  });

  it("posts a PDF to Sanity's file assets, and passes Blob a public put (stubbed)", async () => {
    const seen: string[] = [];
    const fetch = (async (url: string) => {
      seen.push(url);
      return Response.json({
        document: { url: "https://cdn.sanity.io/files/o9vy1q22/production/abc.pdf" },
      });
    }) as unknown as typeof globalThis.fetch;
    await uploadPublic(
      YM,
      { ...upload, file: "launch-linkedin.pdf", contentType: "application/pdf" },
      { env: {}, file: "SANITY_API_WRITE_TOKEN=tok", fetch },
    );
    expect(seen[0]).toMatch(
      /\/assets\/files\/production\?filename=ym-social-s-launch-linkedin-[0-9a-f]{12}\.pdf$/,
    );
    const put = async (pathname: string, _body: Buffer, options: { access: string }) => {
      expect(options.access).toBe("public");
      return { url: `https://abc.public.blob.vercel-storage.com/${pathname}` };
    };
    expect(
      await uploadPublic(YM, upload, { env: { BLOB_READ_WRITE_TOKEN: "t" }, file: null, put }),
    ).toMatch(
      /^https:\/\/abc\.public\.blob\.vercel-storage\.com\/social\/s\/01-cover-feed-[0-9a-f]{12}\.jpg$/,
    );
  });
});

describe("ledgerToken", () => {
  it("reads SOCIAL_LEDGER_BLOB_TOKEN, environment first, and never the card hosting's BLOB_READ_WRITE_TOKEN", () => {
    expect(
      ledgerToken(LEDGER, {
        env: { SOCIAL_LEDGER_BLOB_TOKEN: "env" },
        file: "SOCIAL_LEDGER_BLOB_TOKEN=file",
      }),
    ).toBe("env");
    expect(ledgerToken(LEDGER, { env: {}, file: "SOCIAL_LEDGER_BLOB_TOKEN=file" })).toBe("file");
    expect(
      ledgerToken(LEDGER, {
        env: { BLOB_READ_WRITE_TOKEN: "hosting" },
        file: "BLOB_READ_WRITE_TOKEN=hosting",
      }),
    ).toBeUndefined();
  });
});

describe("ledgerTokenProblem", () => {
  // Shaped like Blob read-write tokens; the secret part is made up.
  const ledgerStore = `vercel_blob_rw_${LEDGER_STORE_ID}_notarealsecret`;
  const otherStore = "vercel_blob_rw_AnotherStore0001_notarealsecret";

  it("accepts only a token for the ym-social-ledger store, and never repeats the token", () => {
    expect(ledgerTokenProblem(LEDGER, ledgerStore)).toBeUndefined();
    for (const token of [otherStore, "not-a-blob-token"]) {
      const problem = ledgerTokenProblem(LEDGER, token);
      expect(problem).toContain("isn't the token of the ym-social-ledger store");
      expect(problem).not.toContain("AnotherStore0001");
      expect(problem).not.toContain("notarealsecret");
    }
  });

  it("stops card hosting from using the ledger store's token", () => {
    expect(() => hostChoice(YM, { env: {}, file: `BLOB_READ_WRITE_TOKEN=${ledgerStore}` })).toThrow(
      /ledger store's token/,
    );
    expect(() =>
      hostChoice(YM, {
        env: { SOCIAL_HOST: "blob" },
        file: `BLOB_READ_WRITE_TOKEN=${ledgerStore}`,
      }),
    ).toThrow(/SOCIAL_LEDGER_BLOB_TOKEN only/);
    expect(hostChoice(YM, { env: {}, file: `BLOB_READ_WRITE_TOKEN=${otherStore}` })).toBe("blob");
  });
});
