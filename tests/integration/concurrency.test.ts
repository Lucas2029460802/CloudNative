import fc from "fast-check"
import { describe, expect, it } from "vitest"

import { reservations } from "../../apps/api/src/db/schema"
import { reservationInput, setupTestApi } from "./helpers"

const api = setupTestApi()

type Slot = { startTime: string; endTime: string }

// Half-hour boundaries from 09:00 to 12:00: few enough that random slots overlap often.
const times = ["09:00", "09:30", "10:00", "10:30", "11:00", "11:30", "12:00"]
const slot = fc
  .tuple(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 1, max: 3 }))
  .map(([start, length]) => ({
    startTime: times[start]!,
    endTime: times[Math.min(start + length, 6)]!,
  }))
const action = fc.oneof(
  slot.map((requested) => ({ kind: "book" as const, ...requested })),
  fc.nat().map((pick) => ({ kind: "cancel" as const, pick }))
)
const MISSING_ID = 2147483647

const overlaps = (a: Slot, b: Slot) =>
  a.startTime < b.endTime && b.startTime < a.endTime

describe("random concurrent bookings and cancellations", () => {
  it("keep confirmed reservations apart and explain every 409", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(slot, { minLength: 1, maxLength: 4 }),
        fc.array(action, { minLength: 2, maxLength: 12 }),
        async (seeded, concurrent) => {
          await api.db.delete(reservations)
          // Seeds go in one at a time, so each outcome is known in advance.
          const booked = new Map<number, Slot>()
          for (const requested of seeded) {
            const created = await api.post(
              "/reservations",
              reservationInput(api.venueIds.hall, requested)
            )
            const blocked = [...booked.values()].some((seed) =>
              overlaps(seed, requested)
            )
            expect(created.status).toBe(blocked ? 409 : 201)
            if (created.status === 201) booked.set(created.body.id, requested)
          }
          const seedIds = [...booked.keys()]

          // Everything in `concurrent` runs at once: bookings race each other and the cancellations.
          const results = await Promise.all(
            concurrent.map(async (step) => {
              if (step.kind === "book")
                return {
                  step,
                  response: await api.post(
                    "/reservations",
                    reservationInput(api.venueIds.hall, step)
                  ),
                }
              const id = seedIds[step.pick % seedIds.length] ?? MISSING_ID
              return {
                step,
                id,
                response: await api.post(`/reservations/${id}/cancel`),
              }
            })
          )
          for (const { step, response } of results)
            if (step.kind === "book" && response.status === 201)
              booked.set(response.body.id, step)

          // A cancel succeeds, or misses only the missing id. A booking succeeds, or
          // its 409 names real bookings of this round, with their times, that overlap it.
          const unexpected = results.filter(({ step, id, response }) => {
            if (step.kind === "cancel")
              return id === MISSING_ID
                ? response.status !== 404
                : response.status !== 200 ||
                    response.body.status !== "cancelled"
            if (response.status === 201) return false
            const conflicts: (Slot & { id: number })[] =
              response.body?.data?.conflicts ?? []
            return !(
              response.status === 409 &&
              response.body.code === "RESERVATION_CONFLICT" &&
              conflicts.length > 0 &&
              conflicts.every(
                (conflict) =>
                  booked.get(conflict.id)?.startTime === conflict.startTime &&
                  booked.get(conflict.id)?.endTime === conflict.endTime &&
                  overlaps(conflict, step)
              )
            )
          })
          expect(unexpected).toEqual([])

          // Exactly the uncancelled seeds and the new bookings remain, and none overlap.
          const cancelled = new Set(results.map((result) => result.id))
          const expected = [...booked.keys()].filter((id) => !cancelled.has(id))
          const confirmed = await api.db
            .$client`select id from reservations where status = 'confirmed'`
          expect(confirmed.map((row) => row.id).toSorted()).toEqual(
            expected.toSorted()
          )
          for (const [index, a] of expected.entries())
            for (const b of expected.slice(index + 1))
              expect(overlaps(booked.get(a)!, booked.get(b)!)).toBe(false)
        }
      ),
      { numRuns: 100 }
    )
  }, 120_000)
})
