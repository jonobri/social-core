/**
 * Buffer's GraphQL API (https://api.buffer.com), with a Bearer key. Error messages carry
 * Buffer's own messages and the HTTP status, never the key.
 */
import type { ScheduleChannel } from "./schedule.js";
import type { Channel, LivePost } from "./types.js";

const ENDPOINT = "https://api.buffer.com";

/** Buffer returns at most this many scheduled posts per call; more means the taken days may be incomplete. */
export const SCHEDULED_PAGE = 100;

/**
 * A failed Buffer call. `codes` are GraphQL error codes, such as `NOT_FOUND`. `definite` is
 * true when Buffer clearly refused the request (it answered with GraphQL errors, a 4xx
 * status or a `MutationError`), so nothing was created. A network failure, a timeout, a 5xx
 * or a reply that isn't JSON leaves `definite` false: Buffer may have done it anyway.
 */
export class BufferError extends Error {
  constructor(
    message: string,
    readonly codes: string[] = [],
    readonly definite = false,
  ) {
    super(message);
    this.name = "BufferError";
  }
}

/** Whether `error` is Buffer clearly refusing (`BufferError.definite`), as opposed to a failure that may hide a success. */
export const isDefiniteRefusal = (error: unknown): boolean =>
  error instanceof BufferError && error.definite;

async function call<T>(
  key: string,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json().catch(() => null)) as {
    data?: T;
    errors?: { message: string; extensions?: { code?: string } }[];
  } | null;
  if (!res.ok || body?.errors?.length || !body?.data) {
    const why = body?.errors?.map((e) => e.message);
    const definite =
      Boolean(body?.errors?.length) ||
      (res.status >= 400 && res.status < 500 && res.status !== 408);
    throw new BufferError(
      `Buffer ${res.status}: ${why?.join("; ") ?? "no data"}`,
      body?.errors?.flatMap((e) => (e.extensions?.code ? [e.extensions.code] : [])) ?? [],
      definite,
    );
  }
  return body.data;
}

export async function getOrganizations(key: string): Promise<{ id: string; name: string }[]> {
  const data = await call<{ account: { organizations: { id: string; name: string }[] } }>(
    key,
    `query { account { organizations { id name } } }`,
  );
  return data.account.organizations;
}

export async function getChannels(key: string, organizationId: string): Promise<Channel[]> {
  const data = await call<{ channels: Channel[] }>(
    key,
    `query ($organizationId: OrganizationId!) {
      channels(input: { organizationId: $organizationId }) {
        id name service isLocked isDisconnected
      }
    }`,
    { organizationId },
  );
  return data.channels;
}

export async function createPost(
  key: string,
  input: unknown,
): Promise<{ id: string; status: string; dueAt: string | null }> {
  const data = await call<{
    createPost: { post?: { id: string; status: string; dueAt: string | null }; message?: string };
  }>(
    key,
    `mutation ($input: CreatePostInput!) {
      createPost(input: $input) {
        ... on PostActionSuccess { post { id status dueAt } }
        ... on MutationError { message }
      }
    }`,
    { input },
  );
  if (!data.createPost.post)
    throw new BufferError(
      data.createPost.message ?? "Buffer returned no post",
      [],
      Boolean(data.createPost.message),
    );
  return data.createPost.post;
}

export async function getPost(
  key: string,
  id: string,
): Promise<{ id: string; status: string; text: string; dueAt: string | null }> {
  const data = await call<{
    post: { id: string; status: string; text: string; dueAt: string | null };
  }>(key, `query ($id: PostId!) { post(input: { id: $id }) { id status text dueAt } }`, { id });
  return data.post;
}

/**
 * Read-only: a post as Buffer has it now, for `sync`, or null when Buffer has no post with
 * this id (deleted in Buffer). Any other failure throws.
 */
export async function getLivePost(key: string, id: string): Promise<LivePost | null> {
  try {
    const data = await call<{ post: LivePost }>(
      key,
      `query ($id: PostId!) { post(input: { id: $id }) { id status dueAt sentAt shareMode error { message } } }`,
      { id },
    );
    return data.post;
  } catch (error) {
    if (error instanceof BufferError && error.codes.includes("NOT_FOUND")) return null;
    throw error;
  }
}

export async function editPost(
  key: string,
  input: unknown,
): Promise<{ id: string; status: string; dueAt: string | null }> {
  const data = await call<{
    editPost: { post?: { id: string; status: string; dueAt: string | null }; message?: string };
  }>(
    key,
    `mutation ($input: EditPostInput!) {
      editPost(input: $input) {
        ... on PostActionSuccess { post { id status dueAt } }
        ... on MutationError { message }
      }
    }`,
    { input },
  );
  if (!data.editPost.post)
    throw new BufferError(
      data.editPost.message ?? "Buffer returned no post",
      [],
      Boolean(data.editPost.message),
    );
  return data.editPost.post;
}

/**
 * What is already scheduled on each channel of the organisation, for the scheduler.
 * `truncated` is true when Buffer returned a full page, so some taken days may be missing.
 */
export async function getScheduleChannels(
  key: string,
  organizationId: string,
): Promise<{ channels: ScheduleChannel[]; truncated: boolean }> {
  const data = await call<{
    channels: { id: string }[];
    posts: { edges: { node: { dueAt: string | null; channelId: string } }[] };
  }>(
    key,
    `query ($organizationId: OrganizationId!) {
      channels(input: { organizationId: $organizationId }) { id }
      posts(first: ${SCHEDULED_PAGE}, input: {
        organizationId: $organizationId, filter: { status: [scheduled] }
      }) { edges { node { dueAt channelId } } }
    }`,
    { organizationId },
  );
  return {
    channels: data.channels.map((c) => ({
      id: c.id,
      taken: data.posts.edges.flatMap(({ node }) =>
        node.channelId === c.id && node.dueAt ? [node.dueAt] : [],
      ),
    })),
    truncated: data.posts.edges.length >= SCHEDULED_PAGE,
  };
}
