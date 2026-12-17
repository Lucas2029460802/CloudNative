import fc from "fast-check"
import { afterEach, describe, expect, it, vi } from "vitest"

import { findAvailableRange } from "../../apps/web/src/lib/availability"
import {
  addDaysISO,
  daySlots,
  durationMinutes,
  freeMinutes,
  fromMinutes,
  minutesSinceMidnight,
  overlaps,
  SLOT_MINUTES,
  toISODate,
  todayISO,
  toMinutes,
} from "../../apps/web/src/lib/time"

describe("time helpers", () => {
  it("converts between HH:mm and minutes", () => {
    expect(toMinutes("09:30")).toBe(570)
    expect(fromMinutes(570)).toBe("09:30")
    expect(durationMinutes({ startTime: "10:00", endTime: "11:30" })).toBe(90)
  })

  it("treats ranges as half-open", () => {
    const morning = { startTime: "09:00", endTime: "10:00" }
    expect(overlaps(morning, { startTime: "10:00", endTime: "11:00" })).toBe(
      false
    )
    expect(overlaps(morning, { startTime: "09:59", endTime: "11:00" })).toBe(
      true
    )
  })
})

describe("daySlots", () => {
  it("splits opening hours into half-hour slots", () => {
    expect(daySlots("09:00", "10:30")).toEqual([
      { startTime: "09:00", endTime: "09:30" },
      { startTime: "09:30", endTime: "10:00" },
      { startTime: "10:00", endTime: "10:30" },
    ])
  })

  it("shortens the last slot when hours do not divide evenly", () => {
    expect(daySlots("09:00", "09:45").at(-1)).toEqual({
      startTime: "09:30",
      endTime: "09:45",
    })
  })
})

describe("freeMinutes", () => {
  const bookings = [
    { startTime: "09:00", endTime: "10:00" },
    { startTime: "13:00", endTime: "14:30" },
  ]

  it("subtracts bookings from the opening hours", () => {
    expect(freeMinutes("08:00", "18:00", bookings)).toBe(600 - 150)
  })

  it("only counts slots that start after now", () => {
    // At 12:10 the next bookable slot starts at 12:30.
    expect(freeMinutes("08:00", "18:00", bookings, toMinutes("12:10"))).toBe(
      330 - 90
    )
    expect(freeMinutes("08:00", "18:00", bookings, toMinutes("18:00"))).toBe(0)
  })
})

describe("calendar dates", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("uses the local calendar date, not the UTC one", () => {
    // 00:30 on 20 October in Asia/Shanghai is still 19 October in UTC.
    expect(toISODate(new Date(2026, 9, 20, 0, 30))).toBe("2026-10-20")
    expect(toISODate(new Date(2026, 11, 31, 23, 59))).toBe("2026-12-31")
  })

  it("adds days across month, year and leap-day boundaries", () => {
    expect(addDaysISO("2026-12-31", 1)).toBe("2027-01-01")
    expect(addDaysISO("2027-01-01", -1)).toBe("2026-12-31")
    expect(addDaysISO("2028-02-28", 1)).toBe("2028-02-29")
    expect(addDaysISO("2027-02-28", 1)).toBe("2027-03-01")
    expect(addDaysISO("2026-11-20", 0)).toBe("2026-11-20")
  })

  it("moves back to the same date after adding and removing days", () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date(2000, 0, 1),
          max: new Date(2099, 11, 31),
          noInvalidDate: true,
        }),
        fc.integer({ min: -1000, max: 1000 }),
        (day, days) => {
          const date = toISODate(day)
          expect(addDaysISO(addDaysISO(date, days), -days)).toBe(date)
        }
      )
    )
  })

  it("reads today and the minutes since midnight from the local clock", () => {
    vi.useFakeTimers({ now: new Date(2027, 0, 1, 0, 5) })
    expect(todayISO()).toBe("2027-01-01")
    expect(minutesSinceMidnight()).toBe(5)
    expect(minutesSinceMidnight(new Date(2026, 10, 20, 0, 0))).toBe(0)
    expect(minutesSinceMidnight(new Date(2026, 10, 20, 23, 59, 59))).toBe(1439)
  })
})

describe("minutes and HH:mm", () => {
  it("round-trip every minute of the day", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 24 * 60 - 1 }), (minutes) => {
        const time = fromMinutes(minutes)
        expect(time).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/)
        expect(toMinutes(time)).toBe(minutes)
      })
    )
  })

  it("gives no slots when the venue opens and closes at the same time", () => {
    expect(daySlots("09:00", "09:00")).toEqual([])
  })
})

// A day on the half-hour grid: opening hours, some booked slots, and maybe a clock
// time around them, often exactly on a slot boundary.
const schedule = fc
  .tuple(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 1, max: 7 }))
  .chain(([openSlot, slotCount]) => {
    const openTime = fromMinutes(openSlot * SLOT_MINUTES)
    const closeTime = fromMinutes((openSlot + slotCount) * SLOT_MINUTES)
    return fc.record({
      openTime: fc.constant(openTime),
      closeTime: fc.constant(closeTime),
      bookings: fc.subarray(daySlots(openTime, closeTime)),
      now: fc.option(
        fc.oneof(
          fc
            .integer({ min: openSlot - 1, max: openSlot + slotCount })
            .map((slot) => slot * SLOT_MINUTES),
          fc.integer({
            min: (openSlot - 1) * SLOT_MINUTES,
            max: (openSlot + slotCount) * SLOT_MINUTES,
          })
        ),
        { nil: undefined }
      ),
    })
  })

const startsAfter = (start: string, now: number | undefined) =>
  now === undefined || toMinutes(start) > now

describe("schedule properties", () => {
  it("free minutes are the unbooked slots that start after now", () => {
    fc.assert(
      fc.property(schedule, ({ openTime, closeTime, bookings, now }) => {
        const expected = daySlots(openTime, closeTime)
          .filter((slot) => startsAfter(slot.startTime, now))
          .filter((slot) => !bookings.some((b) => overlaps(b, slot)))
          .reduce((sum, slot) => sum + durationMinutes(slot), 0)
        expect(freeMinutes(openTime, closeTime, bookings, now)).toBe(expected)
      })
    )
  })

  it("offers the earliest free range that fits before closing", () => {
    fc.assert(
      fc.property(
        schedule,
        fc.constantFrom(30, 45, 60, 120),
        ({ openTime, closeTime, bookings, now }, duration) => {
          const fits = (startTime: string) => {
            const range = {
              startTime,
              endTime: fromMinutes(toMinutes(startTime) + duration),
            }
            return (
              startsAfter(startTime, now) &&
              toMinutes(range.endTime) <= toMinutes(closeTime) &&
              !bookings.some((b) => overlaps(b, range))
            )
          }
          const first = daySlots(openTime, closeTime).find((slot) =>
            fits(slot.startTime)
          )
          expect(
            findAvailableRange(openTime, closeTime, bookings, duration, now)
          ).toEqual(
            first
              ? {
                  startTime: first.startTime,
                  endTime: fromMinutes(toMinutes(first.startTime) + duration),
                }
              : null
          )
        }
      )
    )
  })
})
