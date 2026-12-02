/**
 * When a set's posts go out. YIMBY Melbourne's rule (Jonathan, Nov 2026): every post, the
 * launch and each later one, goes out at 07:45 in Melbourne by default, whatever the
 * channel's queue slots or timezone say.
 *
 * - The launch is the next weekday after today (Melbourne date) on which no channel in the
 *   send has anything scheduled, at 07:45 Melbourne. `--first` replaces that instant.
 * - Each later post goes on the first weekday at least `gap` days after the previous post
 *   of the set on that channel, skipping days the channel already has a post, at 07:45
 *   Melbourne. A previous post already scheduled in Buffer counts, so a later post
 *   scheduled on its own goes after the launch, never before it.
 * - Weekdays only, and never two posts on one channel on one Melbourne date.
 * - `--time HH:MM` changes the wall-clock time for every computed post.
 *
 * Every date and time here is Australia/Melbourne, computed explicitly, so daylight saving
 * (first Sunday in April, first Sunday in October) moves the UTC instant, not the local time.
 */

/** A channel as the scheduler sees it. */
export interface ScheduleChannel {
  id: string;
  /** Instants already scheduled on the channel, in UTC (ISO 8601). */
  taken: string[];
}

export interface Wanted {
  key: string;
  channelId: string;
  /** The post's place in the set; 0 is the launch. */
  order: number;
}

export const MELBOURNE = "Australia/Melbourne";
export const DEFAULT_TIME = "07:45";
export const DEFAULT_GAP = 3;

const DAY_MS = 86_400_000;

/** The Melbourne date at an instant, as yyyy-mm-dd. */
export const localDate = (at: Date, timezone = MELBOURNE) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(at);

/** How far ahead of UTC the zone's wall clock is at an instant, in ms. */
function offsetAt(at: Date, timezone: string): number {
  const shown = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
    .format(at)
    .replace(", ", "T");
  return Date.parse(`${shown}Z`) - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The instant a Melbourne wall-clock time happens on a date, across daylight saving. The
 * offset is taken twice, the second time at the first answer, so a date on which the clocks
 * change still gets that day's offset.
 */
export function localToUtc(date: string, time: string, timezone = MELBOURNE): Date {
  const guess = Date.parse(`${date}T${time}:00Z`);
  const first = guess - offsetAt(new Date(guess), timezone);
  return new Date(guess - offsetAt(new Date(first), timezone));
}

export const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export const isWeekday = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay();
  return d !== 0 && d !== 6;
};

/** `--time`: a 24-hour HH:MM. */
export function parseTime(value: string): string {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!m) throw new Error(`--time needs a 24-hour HH:MM Melbourne time, e.g. 07:45 (got ${value})`);
  return value;
}

/** `--gap`: whole days, at least 1. */
export function parseGap(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`--gap needs a whole number of days, at least 1 (got ${value})`);
  return n;
}

/** The Melbourne dates each channel already has a post on. */
const takenDates = (channel: ScheduleChannel) =>
  new Set(channel.taken.map((t) => localDate(new Date(t))));

/** The first weekday after today (Melbourne) on which no channel has anything, at `time` Melbourne. */
export function nextFreeLaunch(
  channels: ScheduleChannel[],
  time: string = DEFAULT_TIME,
  now: Date = new Date(),
): Date {
  const busy = channels.map(takenDates);
  let date = addDays(localDate(now), 1);
  while (!isWeekday(date) || busy.some((b) => b.has(date))) date = addDays(date, 1);
  return localToUtc(date, time);
}

/** Why a chosen launch instant breaks the rule, or null: a weekend, or a day a channel already has a post. */
export function launchProblem(channels: ScheduleChannel[], launch: Date): string | null {
  const date = localDate(launch);
  if (!isWeekday(date)) return `${date} is a weekend in Melbourne; posts go out on weekdays only.`;
  const busy = channels.filter((c) => takenDates(c).has(date)).map((c) => c.id);
  if (busy.length)
    return `${date} already has a post on channel ${busy.join(", ")}; a channel gets at most one post a day.`;
  return null;
}

/** A post of the same set already scheduled on a channel: later posts count their gap from it. */
export interface Scheduled {
  channelId: string;
  /** The post's place in the set; 0 is the launch. */
  order: number;
  /** When it goes out (UTC). */
  at: Date;
}

/**
 * The instant for every wanted post. The launch (order 0) goes at `launch` on its channels.
 * Each later post goes `gap` or more days after the post before it on its channel, on the
 * next weekday the channel has free, at `time` Melbourne. "The post before it" is the
 * nearest earlier post of the set on that channel: one planned in this call, or one already
 * scheduled (`scheduled`). When there is none, `launch` stands in for it. When `launch` is
 * null too, the post is refused, so a later post scheduled on its own can never land before
 * a launch that is already in Buffer.
 */
export function planSchedule(
  wanted: Wanted[],
  channels: ScheduleChannel[],
  launch: Date | null,
  gap = DEFAULT_GAP,
  time = DEFAULT_TIME,
  scheduled: Scheduled[] = [],
): Map<string, Date> {
  const plan = new Map<string, Date>();
  for (const channel of channels) {
    const taken = takenDates(channel);
    const mine = wanted.filter((w) => w.channelId === channel.id).sort((a, b) => a.order - b.order);
    const before = scheduled.filter(
      (s) => s.channelId === channel.id && !mine.some((w) => w.order === s.order),
    );
    for (const post of mine) {
      if (post.order === 0) {
        if (!launch)
          throw new Error(
            `${post.key}: the launch needs a time (--first, or the next free weekday).`,
          );
        plan.set(post.key, launch);
        taken.add(localDate(launch));
        continue;
      }
      const earlier = [
        ...before.filter((s) => s.order < post.order).map((s) => ({ order: s.order, at: s.at })),
        ...mine
          .filter((w) => w.order < post.order && plan.has(w.key))
          .map((w) => ({ order: w.order, at: plan.get(w.key)! })),
      ].sort((a, b) => a.order - b.order || a.at.getTime() - b.at.getTime());
      const reference = earlier.length ? earlier[earlier.length - 1]!.at : launch;
      if (!reference)
        throw new Error(
          `${post.key}: no earlier post of this set is scheduled on channel ${channel.id}, so there is nothing to count the gap from. Schedule the launch first, or pass --first.`,
        );
      const last = localDate(reference);
      let date = addDays(last, gap);
      while (!isWeekday(date) || taken.has(date)) date = addDays(date, 1);
      plan.set(post.key, localToUtc(date, time));
      taken.add(date);
    }
  }
  return plan;
}

/** "Fri 3 Apr 2026, 7:45 am AEDT": an instant in Melbourne time, for printing. */
export const melbourneTime = (at: Date) =>
  at.toLocaleString("en-AU", {
    timeZone: MELBOURNE,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
