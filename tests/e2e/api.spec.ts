import { expect, test } from "@playwright/test"

// The browser only ever talks to the frontend origin; these checks go through the
// same nginx reverse proxy (/api -> api service).
test.describe("API through the frontend proxy", () => {
  test("reports that the API is connected to the database", async ({
    request,
  }) => {
    const response = await request.get("/api/health")

    expect(response.status()).toBe(200)
    expect(await response.json()).toEqual({ status: "ok", database: "up" })
  })

  test("serves venues as JSON", async ({ request }) => {
    const response = await request.get("/api/venues")

    expect(response.status()).toBe(200)
    expect(response.headers()["content-type"]).toContain("application/json")
    const venues = (await response.json()) as { name: string }[]
    expect(venues.map((venue) => venue.name)).toContain("Aurora Lecture Hall")
  })

  test("returns clear JSON errors without stack traces", async ({
    request,
  }) => {
    const missing = await request.get("/api/reservations/2147483647")
    expect(missing.status()).toBe(404)
    expect(await missing.json()).toMatchObject({
      code: "RESERVATION_NOT_FOUND",
    })

    const invalid = await request.post("/api/reservations", {
      data: { venueId: 1, date: "2026-02-30" },
    })
    expect(invalid.status()).toBe(400)
    const body = await invalid.text()
    expect(JSON.parse(body)).toMatchObject({ code: "BAD_REQUEST" })
    expect(body).not.toMatch(/\bat\s.+\.(js|ts):\d+/)
  })

  test("serves the API reference and client-side routes", async ({
    request,
  }) => {
    const docs = await request.get("/api/docs")
    expect(docs.status()).toBe(200)
    expect(await docs.text()).toContain("<html")

    const deepLink = await request.get("/reservations/123")
    expect(deepLink.status()).toBe(200)
    expect(await deepLink.text()).toContain('<div id="root">')
  })

  // On Kubernetes these requests can spread over several api replicas.
  test("accepts exactly one of many simultaneous bookings for a slot", async ({
    request,
  }) => {
    const runId = Date.now().toString(36)
    const venue = await request.post("/api/venues", {
      data: {
        name: `E2E Race ${runId}`,
        location: "Test Building, 2F",
        capacity: 10,
        openTime: "08:00",
        closeTime: "22:00",
      },
    })
    expect(venue.ok(), await venue.text()).toBeTruthy()
    const { id: venueId } = (await venue.json()) as { id: number }
    const date = new Date(
      Date.now() + 30 * 24 * 60 * 60 * 1000
    ).toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" })

    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        request.post("/api/reservations", {
          data: {
            venueId,
            bookerName: `Racer ${index}`,
            attendeeCount: 2,
            purpose: "Race check",
            date,
            startTime: "10:00",
            endTime: "11:00",
          },
        })
      )
    )
    const statuses = responses.map((response) => response.status())
    expect(statuses.filter((status) => status === 201)).toHaveLength(1)
    expect(statuses.filter((status) => status === 409)).toHaveLength(11)

    const winner = (await responses[statuses.indexOf(201)]!.json()) as {
      id: number
    }
    for (const response of responses.filter((r) => r.status() === 409))
      expect(await response.json()).toMatchObject({
        code: "RESERVATION_CONFLICT",
        data: {
          conflicts: [{ id: winner.id, startTime: "10:00", endTime: "11:00" }],
        },
      })

    const stored = await request.get(
      `/api/reservations?venueId=${venueId}&date=${date}&status=confirmed`
    )
    expect(await stored.json()).toMatchObject([
      { id: winner.id, date, startTime: "10:00", endTime: "11:00" },
    ])
  })
})
