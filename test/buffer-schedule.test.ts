import { describe, expect, it } from "vitest";
import {
  launchProblem,
  localDate,
  localToUtc,
  melbourneTime,
  nextFreeLaunch,
  parseGap,
  parseTime,
  planSchedule,
  type ScheduleChannel,
  type Scheduled,
  type Wanted,
} from "../src/buffer/schedule.js";

const MEL = "Australia/Melbourne";
const wallClock = (d: Date) =>
  new Intl.DateTimeFormat("en-AU", {
    timeZone: MEL,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(d);
const channel = (id = "x", taken: string[] = []): ScheduleChannel => ({ id, taken });
const wanted = (n: number, channelId = "x"): Wanted[] =>
  Array.from({ length: n }, (_, order) => ({ key: `${channelId}/p${order}`, channelId, order }));
const plan = (
  channels: ScheduleChannel[],
  launch: Date,
  w: Wanted[],
  gap?: number,
  time?: string,
) =>
  [...planSchedule(w, channels, launch, gap, time).entries()].map(([k, d]) => ({
    k,
    date: localDate(d),
    time: wallClock(d),
    iso: d.toISOString(),
  }));

describe("localToUtc", () => {
  it("puts 07:45 Melbourne on the right instant either side of both daylight-saving changes", () => {
    // Clocks go back at 03:00 on Sunday 5 April 2026 (AEDT +11 → AEST +10).
    expect(localToUtc("2026-04-03", "07:45").toISOString()).toBe("2026-04-02T20:45:00.000Z");
    expect(localToUtc("2026-04-05", "07:45").toISOString()).toBe("2026-04-04T21:45:00.000Z");
    expect(localToUtc("2026-04-06", "07:45").toISOString()).toBe("2026-04-05T21:45:00.000Z");
    // Clocks go forward at 02:00 on Sunday 4 October 2026 (AEST +10 → AEDT +11).
    expect(localToUtc("2026-10-02", "07:45").toISOString()).toBe("2026-10-01T21:45:00.000Z");
    expect(localToUtc("2026-10-04", "07:45").toISOString()).toBe("2026-10-03T20:45:00.000Z");
    expect(localToUtc("2026-10-05", "07:45").toISOString()).toBe("2026-10-04T20:45:00.000Z");
  });
});

describe("nextFreeLaunch", () => {
  it("launches at 07:45 Melbourne on the next weekday, not today", () => {
    const wed = new Date("2026-11-25T01:00:00Z"); // Wed 25 Nov, 12 pm in Melbourne
    const launch = nextFreeLaunch([channel()], undefined, wed);
    expect(launch.toISOString()).toBe("2026-11-25T20:45:00.000Z");
    expect([localDate(launch), wallClock(launch)]).toEqual(["2026-11-26", "07:45"]);
  });

  it("uses the Melbourne date, not UTC's, to find tomorrow", () => {
    // 23:30 UTC Thu 26 Nov is already 10:30 am Fri 27 Nov in Melbourne, so the launch is Mon 30.
    expect(
      localDate(nextFreeLaunch([channel()], undefined, new Date("2026-11-26T23:30:00Z"))),
    ).toBe("2026-11-30");
  });

  it("skips weekends and days any involved channel already has a post", () => {
    const fri = new Date("2026-11-27T00:00:00Z");
    const taken = [localToUtc("2026-11-30", "18:00").toISOString()];
    const launch = nextFreeLaunch([channel(), channel("y", taken)], undefined, fri);
    expect([localDate(launch), wallClock(launch)]).toEqual(["2026-12-01", "07:45"]);
  });

  it("takes --time for the launch", () => {
    const launch = nextFreeLaunch([channel()], "12:30", new Date("2026-11-25T01:00:00Z"));
    expect(wallClock(launch)).toBe("12:30");
  });

  it("launches at 07:45 across a daylight-saving change", () => {
    // Fri 3 Apr 2026 in Melbourne: the next weekday is Mon 6 Apr, after clocks go back.
    const launch = nextFreeLaunch([channel()], undefined, new Date("2026-04-03T02:00:00Z"));
    expect([localDate(launch), wallClock(launch), launch.toISOString()]).toEqual([
      "2026-04-06",
      "07:45",
      "2026-04-05T21:45:00.000Z",
    ]);
  });
});

describe("planSchedule", () => {
  it("puts the launch and every later post at 07:45 Melbourne, weekdays only, three days apart", () => {
    const launch = localToUtc("2026-11-25", "07:45"); // Wed
    // Wed 25 → Sat 28 is a weekend, so Mon 30; then Thu 3 Dec.
    expect(plan([channel()], launch, wanted(3))).toEqual([
      { k: "x/p0", date: "2026-11-25", time: "07:45", iso: "2026-11-24T20:45:00.000Z" },
      { k: "x/p1", date: "2026-11-30", time: "07:45", iso: "2026-11-29T20:45:00.000Z" },
      { k: "x/p2", date: "2026-12-03", time: "07:45", iso: "2026-12-02T20:45:00.000Z" },
    ]);
  });

  it("keeps 07:45 Melbourne when posts straddle the April change", () => {
    const launch = localToUtc("2026-04-02", "07:45"); // Thu, AEDT
    expect(plan([channel()], launch, wanted(3))).toEqual([
      { k: "x/p0", date: "2026-04-02", time: "07:45", iso: "2026-04-01T20:45:00.000Z" },
      { k: "x/p1", date: "2026-04-06", time: "07:45", iso: "2026-04-05T21:45:00.000Z" },
      { k: "x/p2", date: "2026-04-09", time: "07:45", iso: "2026-04-08T21:45:00.000Z" },
    ]);
  });

  it("keeps 07:45 Melbourne when posts straddle the October change", () => {
    const launch = localToUtc("2026-10-01", "07:45"); // Thu, AEST
    expect(plan([channel()], launch, wanted(3))).toEqual([
      { k: "x/p0", date: "2026-10-01", time: "07:45", iso: "2026-09-30T21:45:00.000Z" },
      { k: "x/p1", date: "2026-10-05", time: "07:45", iso: "2026-10-04T20:45:00.000Z" },
      { k: "x/p2", date: "2026-10-08", time: "07:45", iso: "2026-10-07T20:45:00.000Z" },
    ]);
  });

  it("never puts two posts on one channel in a day, and skips its taken days", () => {
    const launch = localToUtc("2026-11-25", "07:45");
    const taken = [
      localToUtc("2026-11-30", "10:00").toISOString(),
      localToUtc("2026-12-03", "21:00").toISOString(),
    ];
    expect(plan([channel("x", taken)], launch, wanted(3)).map((r) => r.date)).toEqual([
      "2026-11-25",
      "2026-12-01",
      "2026-12-04",
    ]);
  });

  it("counts a taken post by its Melbourne date, not its UTC date", () => {
    const launch = localToUtc("2026-11-25", "07:45");
    // 22:00 UTC Sun 29 Nov is 9 am Mon 30 Nov in Melbourne.
    expect(
      plan([channel("x", ["2026-11-29T22:00:00Z"])], launch, wanted(2)).map((r) => r.date),
    ).toEqual(["2026-11-25", "2026-12-01"]);
  });

  it("schedules each channel on its own, from the same launch", () => {
    const launch = localToUtc("2026-11-25", "07:45");
    const rows = plan(
      [channel("x"), channel("y", [localToUtc("2026-11-30", "12:00").toISOString()])],
      launch,
      [...wanted(2, "x"), ...wanted(2, "y")],
    );
    expect(rows.map((r) => `${r.k} ${r.date} ${r.time}`)).toEqual([
      "x/p0 2026-11-25 07:45",
      "x/p1 2026-11-30 07:45",
      "y/p0 2026-11-25 07:45",
      "y/p1 2026-12-01 07:45",
    ]);
  });

  it("takes --gap and --time, and keeps a --first launch instant as given", () => {
    const first = new Date("2026-11-25T23:00:00Z"); // Thu 26 Nov, 10 am Melbourne
    expect(plan([channel()], first, wanted(3), 5, "12:15")).toEqual([
      { k: "x/p0", date: "2026-11-26", time: "10:00", iso: "2026-11-25T23:00:00.000Z" },
      { k: "x/p1", date: "2026-12-01", time: "12:15", iso: "2026-12-01T01:15:00.000Z" },
      { k: "x/p2", date: "2026-12-07", time: "12:15", iso: "2026-12-07T01:15:00.000Z" },
    ]);
  });

  it("puts later posts gap days after the launch on a channel that has no launch post", () => {
    const launch = localToUtc("2026-11-25", "07:45");
    expect(
      plan([channel()], launch, [{ key: "x/p2", channelId: "x", order: 2 }]).map((r) => r.date),
    ).toEqual(["2026-11-30"]);
  });

  it("counts a later post scheduled on its own from the launch already in Buffer, not from a new launch date", () => {
    // Thu 26 Nov: the launch is already scheduled for Wed 2 Dec, so the quote goes Mon 7 Dec.
    const launchAt = localToUtc("2026-12-02", "07:45");
    const scheduled: Scheduled[] = [{ channelId: "x", order: 0, at: launchAt }];
    const rows = planSchedule(
      [{ key: "x/p1", channelId: "x", order: 1 }],
      [channel("x", [launchAt.toISOString()])],
      null,
      3,
      "07:45",
      scheduled,
    );
    expect([...rows.values()].map((d) => `${localDate(d)} ${wallClock(d)}`)).toEqual([
      "2026-12-07 07:45",
    ]);
  });

  it("counts from the nearest earlier post of the set, and ignores later ones", () => {
    const scheduled: Scheduled[] = [
      { channelId: "x", order: 0, at: localToUtc("2026-12-02", "07:45") },
      { channelId: "x", order: 1, at: localToUtc("2026-12-07", "07:45") },
      { channelId: "x", order: 3, at: localToUtc("2026-12-21", "07:45") },
    ];
    const rows = planSchedule(
      [{ key: "x/p2", channelId: "x", order: 2 }],
      [channel()],
      null,
      3,
      "07:45",
      scheduled,
    );
    expect([...rows.values()].map((d) => localDate(d))).toEqual(["2026-12-10"]);
  });

  it("refuses a later post when neither a launch time nor an earlier scheduled post is known", () => {
    expect(() =>
      planSchedule([{ key: "x/p1", channelId: "x", order: 1 }], [channel()], null),
    ).toThrow(/nothing to count the gap from/);
  });
});

describe("launchProblem", () => {
  it("refuses a --first on a weekend or on a day a channel already has a post", () => {
    expect(launchProblem([channel()], localToUtc("2026-11-28", "07:45"))).toMatch(/weekend/);
    expect(
      launchProblem(
        [channel("x", [localToUtc("2026-11-26", "16:00").toISOString()])],
        localToUtc("2026-11-26", "07:45"),
      ),
    ).toMatch(/already has a post on channel x/);
    expect(launchProblem([channel()], localToUtc("2026-11-26", "07:45"))).toBeNull();
  });
});

describe("flags", () => {
  it("parses --time as 24-hour HH:MM and --gap as whole days", () => {
    expect(parseTime("07:45")).toBe("07:45");
    for (const bad of ["7:45", "24:00", "07:60", "0745"])
      expect(() => parseTime(bad), bad).toThrow(/HH:MM/);
    expect(parseGap("3")).toBe(3);
    for (const bad of ["0", "-1", "2.5", "x"])
      expect(() => parseGap(bad), bad).toThrow(/whole number/);
  });

  it("prints times in Melbourne, with the zone", () => {
    expect(melbourneTime(new Date("2026-04-05T21:45:00Z"))).toMatch(
      /Mon.*6 Apr.*2026.*7:45.*am.*AEST/i,
    );
    expect(melbourneTime(new Date("2026-04-02T20:45:00Z"))).toMatch(/Fri.*3 Apr.*7:45.*AEDT/i);
  });
});
