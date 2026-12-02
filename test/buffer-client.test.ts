import { afterEach, describe, expect, it, vi } from "vitest";
import { createPost, isDefiniteRefusal } from "../src/buffer/client.js";

/** `createPost`'s error for one stubbed answer from Buffer (nothing reaches Buffer). */
async function failure(answer: () => Promise<Response>): Promise<unknown> {
  vi.stubGlobal("fetch", vi.fn(answer));
  return createPost("not-a-key", {}).then(
    () => undefined,
    (error: unknown) => error,
  );
}

const json = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Buffer refusals", () => {
  it("counts only a clear answer from Buffer as a refusal, so a lost or garbled reply never frees a claim", async () => {
    // Buffer said no: nothing was created.
    expect(
      isDefiniteRefusal(
        await failure(
          json(200, { errors: [{ message: "invalid", extensions: { code: "BAD_USER_INPUT" } }] }),
        ),
      ),
    ).toBe(true);
    expect(isDefiniteRefusal(await failure(json(401, { message: "unauthorised" })))).toBe(true);
    expect(
      isDefiniteRefusal(
        await failure(json(200, { data: { createPost: { message: "Channel is locked" } } })),
      ),
    ).toBe(true);
    // Buffer may have created the post: the reply was lost, an outage page, or no data.
    expect(
      isDefiniteRefusal(await failure(async () => Promise.reject(new TypeError("fetch failed")))),
    ).toBe(false);
    expect(
      isDefiniteRefusal(
        await failure(async () => new Response("<html>Bad gateway</html>", { status: 502 })),
      ),
    ).toBe(false);
    expect(isDefiniteRefusal(await failure(json(200, {})))).toBe(false);
  });
});
