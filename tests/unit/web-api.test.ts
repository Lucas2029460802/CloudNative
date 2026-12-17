// lib/api.ts relies on the web app's typed translation keys, a global type augmentation.
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="../../apps/web/src/locales/i18next.d.ts" />
import { describe, expect, it, vi } from "vitest"

import { describeError, isNotFound, orpc } from "../../apps/web/src/lib/api"

// The API client binds `fetch` and the origin when lib/api.ts loads, so stub them first.
const fetchMock = vi.hoisted(() => {
  vi.stubGlobal("location", { origin: "http://localhost:8080" })
  const mock = vi.fn<typeof fetch>()
  vi.stubGlobal("fetch", mock)
  return mock
})

/** Shows which message key and values were chosen, instead of the translated text. */
const t = ((key: string, values?: Record<string, unknown>) =>
  values
    ? `${key}(${Object.entries(values)
        .map(([name, value]) => `${name}=${String(value)}`)
        .join("; ")})`
    : key) as unknown as Parameters<typeof describeError>[1]

/** Fetches a reservation from an API that fails with `status` and the oRPC error `body`. */
async function failingCall(status: number, body: object) {
  fetchMock.mockResolvedValueOnce(
    Response.json({ defined: true, status, ...body }, { status })
  )
  return orpc.reservations.get.call({ id: 7 }).then(
    () => expect.unreachable("the call should fail"),
    (error: unknown) => error
  )
}

describe("describeError", () => {
  it("lists every conflicting booking", async () => {
    const error = await failingCall(409, {
      code: "RESERVATION_CONFLICT",
      message: "Time conflict",
      data: {
        conflicts: [
          { id: 1, startTime: "09:00", endTime: "10:00" },
          { id: 2, startTime: "13:00", endTime: "14:30" },
        ],
      },
    })
    expect(describeError(error, t)).toBe(
      "errors.RESERVATION_CONFLICT(slots=common.timeRange(start=09:00; end=10:00), common.timeRange(start=13:00; end=14:30))"
    )
  })

  it("fills a known error's message with its data", async () => {
    const error = await failingCall(400, {
      code: "CAPACITY_EXCEEDED",
      message: "Too many attendees",
      data: { capacity: 12 },
    })
    expect(describeError(error, t)).toBe(
      "errors.CAPACITY_EXCEEDED(capacity=12)"
    )
  })

  it("translates validation failures and not-found errors", async () => {
    const invalid = await failingCall(400, {
      code: "BAD_REQUEST",
      message: "Input validation failed",
    })
    expect(describeError(invalid, t)).toBe("errors.BAD_REQUEST")
    expect(isNotFound(invalid)).toBe(false)

    const missing = await failingCall(404, {
      code: "RESERVATION_NOT_FOUND",
      message: "Reservation not found",
    })
    expect(describeError(missing, t)).toBe("errors.RESERVATION_NOT_FOUND")
    expect(isNotFound(missing)).toBe(true)
  })

  it("passes on the message of other client errors but hides server ones", async () => {
    const limited = await failingCall(429, {
      code: "TOO_MANY_REQUESTS",
      message: "Slow down",
    })
    expect(describeError(limited, t)).toBe("Slow down")

    const crashed = await failingCall(500, {
      code: "INTERNAL_SERVER_ERROR",
      message: "column does not exist",
    })
    expect(describeError(crashed, t)).toBe("errors.unknown")
  })

  it("blames the network when no API error came back", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    const error = await orpc.reservations.get
      .call({ id: 7 })
      .catch((failure: unknown) => failure)
    expect(describeError(error, t)).toBe("errors.network")
    expect(isNotFound(error)).toBe(false)
  })

  it("calls the API on the page's own origin", async () => {
    await failingCall(404, { code: "RESERVATION_NOT_FOUND", message: "" })
    const [request] = fetchMock.mock.lastCall!
    expect((request as Request).url).toBe(
      "http://localhost:8080/api/reservations/7"
    )
  })
})
