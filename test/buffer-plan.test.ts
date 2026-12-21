import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  cardFile,
  channelProblem,
  checkVariant,
  createPostInput,
  editProblem,
  LIMITS,
  pairChannels,
  parseAt,
  POST_LIMITS,
  postLength,
} from "../src/buffer/plan.js";
import type { PostSet, Service, ThreadPost } from "../src/buffer/types.js";

// What YIMBY Melbourne's studio builds for a press release with a carousel launch and a radio
// spot (`postSet` in its model): written by that code, so these tests see a real set.
const set: PostSet = JSON.parse(
  readFileSync(new URL("./fixtures/post-set.json", import.meta.url), "utf8"),
);
const source = { title: "Homes near trains" };
const ok = { isLocked: false, isDisconnected: false };
const channels = [
  { id: "x1", name: "X", service: "twitter", ...ok },
  { id: "ig", name: "IG", service: "instagram", ...ok },
  { id: "li", name: "LI", service: "linkedin", ...ok },
  { id: "bs", name: "BS", service: "bluesky", ...ok },
];
const all = () => true;
const variantOf = (post: number, service: Service) => set.posts[post]!.variants[service]!;

describe("LIMITS", () => {
  it("agrees with POST_LIMITS, Bluesky's 300 included", () => {
    for (const [service, limit] of Object.entries(POST_LIMITS))
      expect(LIMITS[service as Service].text, service).toBe(limit);
    expect(LIMITS.bluesky.text).toBe(300);
  });
});

describe("postLength", () => {
  it("counts code points everywhere but X", () => {
    expect(postLength("linkedin", "a → b…")).toBe(6);
  });

  it("on X, counts a link as 23 and arrows, ellipses and emoji as two", () => {
    expect(postLength("twitter", "Read it: https://example.com/a/very/long/path")).toBe(9 + 23);
    expect(postLength("twitter", "a → b…")).toBe(8);
    expect(postLength("twitter", "“quoted”—dash")).toBe(13);
  });
});

describe("createPostInput", () => {
  const job = pairChannels(set.posts.slice(1), channels).jobs.find((j) => j.service === "twitter")!;
  const urls = new Map([
    ["radio-landscape.jpg", "https://cdn.sanity.io/images/o9vy1q22/production/a.jpg"],
  ]);

  it("only publishes by itself when asked to", () => {
    expect(createPostInput(set, job, urls, { kind: "draft" }).saveToDraft).toBe(true);
    expect(createPostInput(set, job, urls, { kind: "queue" }).saveToDraft).toBe(false);
    expect(
      createPostInput(set, job, urls, { kind: "at", dueAt: "2027-01-01T00:00:00Z" }),
    ).toMatchObject({ saveToDraft: false, mode: "customScheduled", dueAt: "2027-01-01T00:00:00Z" });
  });

  it("sends an X post with a reply as a thread, the link in the second post", () => {
    const input = createPostInput(set, job, urls, { kind: "draft" });
    expect(input.text).toBe("On air.");
    expect(input.metadata).toEqual({
      twitter: {
        thread: [
          { text: "On air.", assets: input.assets },
          { text: "Read more: https://yimby.melbourne/news/homes-near-trains", assets: [] },
        ],
      },
    });
  });

  it("sends an X thread in order, each post with its own cards, the link last", () => {
    const press = { card: "01-press", format: "feed" };
    const variant = { ...job.variant, thread: [{ text: "Two.", cards: [press] }] };
    const files = new Map([...urls, ["01-press-feed.jpg", "https://x/press.jpg"]]);
    const input = createPostInput(set, { ...job, variant }, files, { kind: "draft" });
    expect(input.metadata).toEqual({
      twitter: {
        thread: [
          { text: "On air.", assets: input.assets },
          {
            text: "Two.",
            assets: [
              { image: { url: "https://x/press.jpg", metadata: { altText: set.alt["01-press"] } } },
            ],
          },
          { text: job.variant.reply, assets: [] },
        ],
      },
    });
  });

  it("sends a post with no reply as one post", () => {
    const li = pairChannels(set.posts.slice(1), channels).jobs.find((j) => j.service === "linkedin")!;
    expect(createPostInput(set, li, urls, { kind: "draft" })).not.toHaveProperty("metadata");
  });

  it("sends each image with its alt text", () => {
    expect(createPostInput(set, job, urls, { kind: "draft" }).assets).toEqual([
      { image: { url: urls.get("radio-landscape.jpg"), metadata: { altText: set.alt.radio } } },
    ]);
  });

  it("sends the LinkedIn carousel as one PDF with the first slide as its thumbnail", () => {
    const li = pairChannels(set.posts.slice(0, 1), channels).jobs.find(
      (j) => j.service === "linkedin",
    )!;
    const files = new Map([
      ["launch-linkedin.pdf", "https://x/p.pdf"],
      ["01-press-feed.jpg", "https://x/c.jpg"],
    ]);
    expect(createPostInput(set, li, files, { kind: "draft" }).assets).toEqual([
      {
        document: { url: "https://x/p.pdf", thumbnailUrl: "https://x/c.jpg", title: source.title },
      },
    ]);
    expect(checkVariant(set, "twitter", variantOf(0, "linkedin"), all).join()).toMatch(
      /LinkedIn only/,
    );
  });
});

describe("checkVariant", () => {
  const ref = { card: "radio", format: "landscape" as const };

  it.each([
    [
      "X text over 280",
      "twitter",
      { text: "x".repeat(281), cards: [ref] },
      /281 characters, limit 280/,
    ],
    [
      "Bluesky text over 300",
      "bluesky",
      { text: "x".repeat(301), cards: [ref] },
      /301 characters, limit 300/,
    ],
    ["too many images", "bluesky", { text: "x", cards: Array(5).fill(ref) }, /5 images/],
    [
      "missing alt text",
      "linkedin",
      { text: "x", cards: [{ ...ref, card: "nope" }] },
      /no alt text/,
    ],
    [
      "a spaced em dash",
      "linkedin",
      { text: "Homes — near trains", cards: [ref] },
      /spaced em dash/,
    ],
    [
      "a link in X's first post",
      "twitter",
      { text: "Our launch.\n\nhttps://yimby.melbourne/news/homes-near-trains", cards: [ref] },
      /a link in the first post/,
    ],
    ["a reply off X", "linkedin", { text: "x", reply: "https://x.org", cards: [ref] }, /X only/],
    ["an empty reply", "twitter", { text: "x", reply: " ", cards: [ref] }, /an empty reply/],
    [
      "a reply that is only a link",
      "twitter",
      { text: "x", reply: "https://yimby.melbourne/news/homes-near-trains", cards: [ref] },
      /only a link/,
    ],
    [
      "an X reply over 280",
      "twitter",
      { text: "x", reply: "x".repeat(281), cards: [ref] },
      /reply is 281 characters, limit 280/,
    ],
    [
      "a story",
      "linkedin",
      { text: "x", cards: [{ card: "quote", format: "story" as const }] },
      /posted by hand/,
    ],
  ] as const)("rejects %s", (_name, service, variant, problem) => {
    expect(
      checkVariant(set, service, { ...variant, cards: [...variant.cards] }, all).join(),
    ).toMatch(problem);
  });

  it.each<[string, Service, ThreadPost, RegExp]>([
    ["a thread off X", "linkedin", { text: "y", cards: [] }, /a thread is X only/],
    ["a link inside a thread", "twitter", { text: "y https://x.org", cards: [] }, /a link in thread post 2/],
    ["a thread post over 280", "twitter", { text: "y".repeat(281), cards: [] }, /post 2 is 281 characters, limit 280/],
    [
      "a thread card with no alt text",
      "twitter",
      { text: "y", cards: [{ card: "nope", format: "feed" }] },
      /nope has no alt text/,
    ],
  ])("rejects %s", (_name, service, post, problem) => {
    expect(checkVariant(set, service, { text: "x", thread: [post], cards: [ref] }, all).join()).toMatch(problem);
  });

  it("accepts an unspaced em dash, and X's link in the reply, counted as 23", () => {
    expect(checkVariant(set, "linkedin", { text: "Homes—near trains", cards: [ref] }, all)).toEqual(
      [],
    );
    const reply = `${"x".repeat(255)}\n\nhttps://yimby.melbourne/news/${"a".repeat(80)}`;
    expect(checkVariant(set, "twitter", { text: "x".repeat(280), reply, cards: [ref] }, all)).toEqual(
      [],
    );
  });

  it("rejects a card whose JPEG has not been shot", () => {
    expect(checkVariant(set, "linkedin", { text: "x", cards: [ref] }, () => false).join()).toMatch(
      /radio-landscape\.jpg isn't rendered \(pnpm social:shoot homes-near-trains\)/,
    );
  });
});

describe("pairChannels", () => {
  it("refuses to choose between two channels on one network", () => {
    const two = [...channels, { id: "x2", name: "X2", service: "twitter", ...ok }];
    const { ambiguous, jobs } = pairChannels(set.posts.slice(1), two);
    expect(ambiguous).toEqual(["twitter"]);
    expect(jobs.map((j) => j.service).sort()).toEqual(["bluesky", "linkedin"]);
    expect(
      pairChannels(set.posts.slice(1), two, ["x2", "li"]).jobs.map((j) => j.channel.id),
    ).toEqual(["li", "x2"]);
  });

  it("reports a network with no channel", () => {
    expect(pairChannels(set.posts.slice(1), channels.slice(0, 1)).unmatched.sort()).toEqual([
      "bluesky",
      "linkedin",
    ]);
  });
});

describe("editProblem", () => {
  const job = pairChannels(set.posts.slice(1), channels).jobs[0]!;
  const text = job.variant.text;

  it("won't overwrite a sent post, or text someone changed in Buffer", () => {
    expect(editProblem({ status: "draft", text }, job)).toBeNull();
    expect(editProblem({ status: "sent", text }, job)).toMatch(/already sent/);
    expect(editProblem({ status: "draft", text: `${text}!` }, job)).toMatch(/--overwrite/);
  });
});

describe("channelProblem", () => {
  const [channel] = channels;

  it("takes nothing on a locked channel, and only drafts on a disconnected one", () => {
    const locked = { ...channel!, isLocked: true };
    const cut = { ...channel!, isDisconnected: true };
    expect(channelProblem(locked, { kind: "draft" })).toMatch(/locked/);
    expect(channelProblem(cut, { kind: "draft" })).toBeNull();
    expect(channelProblem(cut, { kind: "queue" })).toMatch(/disconnected/);
    expect(channelProblem(cut, { kind: "at", dueAt: "2027-01-01T00:00:00Z" })).toMatch(
      /disconnected/,
    );
    expect(channelProblem(channel!, { kind: "queue" })).toBeNull();
  });
});

describe("parseAt", () => {
  const now = new Date("2026-11-24T00:00:00Z");

  it("keeps the offset's instant", () => {
    expect(parseAt("2026-11-25T07:45+11:00", now)).toBe("2026-11-24T20:45:00.000Z");
  });

  it("refuses a time with no offset, and one in the past, naming the flag", () => {
    expect(() => parseAt("2026-11-25T07:45", now)).toThrow(/--at needs .* offset/);
    expect(() => parseAt("2026-11-25T07:45", now, "--first")).toThrow(/--first needs/);
    expect(() => parseAt("2026-11-23T07:45Z", now)).toThrow(/past/);
  });
});
