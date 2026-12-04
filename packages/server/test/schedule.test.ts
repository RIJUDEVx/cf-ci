import { describe, expect, it } from "vitest"
import { nextCron, parseCron, scheduleProblem } from "../src/schedule.ts"

// Silent failures this guards, in order of harm:
// - a schedule firing twice in the repeated hour, or never across a spring-forward gap;
// - the day-of-month/day-of-week rule read as AND instead of OR (or the reverse);
// - Sunday 7 dropped, so a weekend schedule never fires;
// - the zone ignored, so a 9am Kolkata schedule fires at 9am UTC;
// - an invalid cron or zone armed and then failing every fire, instead of refused at evaluation.

describe("cron fields", () => {
  it("parses ranges, lists and steps", () => {
    expect(parseCron("*/15 9-17 1,15 * *")).toMatchObject({
      minute: [0, 15, 30, 45],
      hour: [9, 10, 11, 12, 13, 14, 15, 16, 17],
      dayOfMonth: [1, 15],
    })
  })

  it("parses names case-insensitively and treats Sunday 7 as Sunday 0", () => {
    expect(parseCron("0 0 * JAN mon").dayOfWeek).toEqual([1])
    expect(parseCron("0 0 * * 7").dayOfWeek).toEqual([0])
    expect(parseCron("0 0 * * 0").dayOfWeek).toEqual([0])
    expect(parseCron("0 0 * DEC SUN").month).toEqual([12])
  })

  it("rejects the shapes that would otherwise arm a dead or wild schedule", () => {
    for (const bad of ["", "* * * *", "* * * * * *", "61 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "*/0 * * * *", "5-2 * * * *", "nope * * * *", "* * * FOO *"]) {
      expect(() => parseCron(bad), bad).toThrow()
    }
  })
})

describe("day-of-month / day-of-week", () => {
  // May 2026: the 1st is a Friday, the 3rd and 10th are Sundays.
  it("uses OR when both fields are restricted", () => {
    // "the 1st or a Sunday": May 1 (Friday the 1st) matches, May 2 does not, May 3 (Sunday) does.
    expect(nextCron("0 0 1 * 0", "UTC", Date.UTC(2026, 4, 1, 0, 0))).toBe(Date.UTC(2026, 4, 3, 0, 0))
    expect(nextCron("0 0 1 * 0", "UTC", Date.UTC(2026, 4, 1, 0, 0) - 1)).toBe(Date.UTC(2026, 4, 1, 0, 0))
  })

  it("lets a starred field defer to the other one", () => {
    // Sundays only: May 1 is a Friday, so the next fire is May 3.
    expect(nextCron("0 0 * * 0", "UTC", Date.UTC(2026, 4, 1, 0, 0))).toBe(Date.UTC(2026, 4, 3, 0, 0))
    // The 1st only: May 2 is a Saturday, so the next fire is June 1.
    expect(nextCron("0 0 1 * *", "UTC", Date.UTC(2026, 4, 2, 0, 0))).toBe(Date.UTC(2026, 5, 1, 0, 0))
  })
})

describe("next fire", () => {
  it("is strictly after the reference, so a fire never refires itself", () => {
    const at = Date.UTC(2026, 0, 1, 0, 0)
    expect(nextCron("* * * * *", "UTC", at)).toBe(at + 60_000)
    expect(nextCron("0 0 * * *", "UTC", at)).toBe(Date.UTC(2026, 0, 2, 0, 0))
    expect(nextCron("*/15 * * * *", "UTC", Date.UTC(2026, 0, 1, 0, 7))).toBe(Date.UTC(2026, 0, 1, 0, 15))
  })

  it("honours the time zone instead of firing at the UTC wall time", () => {
    // 9am in Kolkata is 03:30 UTC.
    expect(nextCron("0 9 * * *", "Asia/Kolkata", Date.UTC(2026, 0, 1, 0, 0))).toBe(Date.UTC(2026, 0, 1, 3, 30))
  })

  it("fires once at the next valid minute when spring-forward skips the wall time", () => {
    // 2026-03-08 02:30 does not exist in America/New_York; 03:00 EDT is 07:00Z.
    const fire = nextCron("30 2 * * *", "America/New_York", Date.UTC(2026, 2, 8, 0, 0))
    expect(fire).toBe(Date.UTC(2026, 2, 8, 7, 0))
    // And the following day is back to normal: 02:30 EDT is 06:30Z.
    expect(nextCron("30 2 * * *", "America/New_York", fire)).toBe(Date.UTC(2026, 2, 9, 6, 30))
  })

  it("fires once in the repeated hour instead of twice", () => {
    // 2026-11-01 01:30 happens at 05:30Z (EDT) and again at 06:30Z (EST).
    const first = nextCron("30 1 * * *", "America/New_York", Date.UTC(2026, 10, 1, 5, 29))
    expect(first).toBe(Date.UTC(2026, 10, 1, 5, 30))
    // From the first occurrence the next fire is the next day, not the second occurrence.
    expect(nextCron("30 1 * * *", "America/New_York", first)).toBe(Date.UTC(2026, 10, 2, 6, 30))
  })

  it("refuses a schedule that can never match instead of arming it", () => {
    expect(() => nextCron("0 0 30 2 *", "UTC", Date.UTC(2026, 0, 1))).toThrow()
  })
})

describe("evaluation report", () => {
  it("is null for a usable schedule and names the cause otherwise", () => {
    expect(scheduleProblem("0 3 * * *", "Asia/Kolkata")).toBeNull()
    expect(scheduleProblem("61 * * * *", "UTC")).toMatch(/minute/)
    expect(scheduleProblem("0 3 * * *", "Mars/Olympus")).toMatch(/time zone/)
    expect(scheduleProblem("0 0 30 2 *", "UTC")).toMatch(/never fire/)
  })
})
