import { afterAll, expect, it, vi } from "vitest"

import {
  collectPrometheusMetrics,
  createBusinessMetrics,
  createMetrics,
} from "../../apps/api/src/lib/metrics"
import { reservationInput, setupTestApi } from "./helpers"

const { exporter, meterProvider } = createMetrics()
const metrics = createBusinessMetrics(meterProvider.getMeter("venue-booking"))
const api = setupTestApi({ meterProvider, metrics })

afterAll(() => meterProvider.shutdown())

async function expectReservationCounts(
  created: number,
  conflicts: number,
  cancelled: number
) {
  const scrape = await collectPrometheusMetrics(exporter)
  expect(
    scrape
      .split("\n")
      .filter((line) => line.startsWith("venue_reservations_"))
      .toSorted()
  ).toEqual([
    `venue_reservations_cancelled_total ${cancelled}`,
    `venue_reservations_conflicts_total ${conflicts}`,
    `venue_reservations_created_total ${created}`,
  ])
}

const httpLabels = [
  "http_request_method",
  "http_response_status_code",
  "http_route",
  "service_name",
]
const metricLabels: Record<string, string[]> = {
  http_server_request_duration_count: httpLabels,
  http_server_request_duration_sum: httpLabels,
  http_server_request_duration_bucket: [...httpLabels, "le"],
  process_cpu_time_total: ["process_cpu_state"],
  process_cpu_utilization: ["process_cpu_state"],
  process_memory_usage: [],
  target_info: [
    "service_name",
    "telemetry_sdk_language",
    "telemetry_sdk_name",
    "telemetry_sdk_version",
  ],
  venue_reservations_cancelled_total: [],
  venue_reservations_conflicts_total: [],
  venue_reservations_created_total: [],
}

it("scrapes reservation outcomes and HTTP durations with bounded labels", async () => {
  const bookerName = "Metrics Test Booker"
  const email = "metrics-test@example.com"
  const input = reservationInput(api.venueIds.hall, {
    bookerName,
    purpose: email,
  })

  await expectReservationCounts(0, 0, 0)

  const created = await api.post("/reservations", input)
  expect(created.status).toBe(201)
  await expectReservationCounts(1, 0, 0)

  const conflict = await api.post("/reservations", input)
  expect(conflict.status).toBe(409)
  expect(conflict.body.code).toBe("RESERVATION_CONFLICT")
  await expectReservationCounts(1, 1, 0)

  const cancelPath = `/reservations/${created.body.id}/cancel`
  expect((await api.post(cancelPath)).status).toBe(200)
  await expectReservationCounts(1, 1, 1)
  expect((await api.post(cancelPath)).status).toBe(200)
  await expectReservationCounts(1, 1, 1)

  expect(
    (await api.get(`/reservations?q=${encodeURIComponent(email)}`)).status
  ).toBe(200)
  expect((await api.get(`/missing/${email}`)).status).toBe(404)
  expect((await api.get("/health")).status).toBe(200)

  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const select = vi.spyOn(api.db, "select").mockImplementationOnce(() => {
    throw new Error(email)
  })
  try {
    expect((await api.get("/venues")).status).toBe(500)
  } finally {
    select.mockRestore()
    log.mockRestore()
  }

  const scrape = await collectPrometheusMetrics(exporter)
  const metricNames = new Set<string>()
  const serviceNames = new Set<string | undefined>()
  const errorTypes = new Set<string>()
  const httpCounts: Record<string, number> = {}
  for (const line of scrape.split("\n")) {
    if (!line || line.startsWith("#")) continue

    const [, name, rawLabels = "", value] = /^(\w+)(?:\{(.*)\})? (\S+)$/.exec(
      line
    )!
    const labels = Object.fromEntries(
      Array.from(
        rawLabels.matchAll(/(\w+)="((?:\\.|[^"\\])*)"/g),
        ([, key, label]) => [key!, label!]
      )
    )
    const allowed = metricLabels[name!] ?? []
    const status = labels.http_response_status_code
    expect(Object.keys(labels).toSorted()).toEqual(
      [...allowed, ...(Number(status) >= 500 ? ["error_type"] : [])].toSorted()
    )
    metricNames.add(name!)

    if (name === "http_server_request_duration_count") {
      serviceNames.add(labels.service_name)
      if (labels.error_type) errorTypes.add(labels.error_type)
      httpCounts[
        `${labels.http_request_method} ${labels.http_route} ${status}`
      ] = Number(value)
    }
  }

  expect(metricNames).toEqual(new Set(Object.keys(metricLabels)))
  expect(serviceNames).toEqual(new Set(["venue-booking-api"]))
  expect(errorTypes).toEqual(new Set(["500"]))
  expect(httpCounts).toEqual({
    "GET /reservations 200": 1,
    "GET /unmatched 404": 1,
    "GET /venues 500": 1,
    "POST /reservations 201": 1,
    "POST /reservations 409": 1,
    "POST /reservations/{id}/cancel 200": 2,
  })
  expect(scrape).toMatch(
    /^http_server_request_duration_bucket\{.*le="0\.001"\} \d+$/m
  )
  expect(scrape).toMatch(
    /^http_server_request_duration_bucket\{.*le="0\.005"\} \d+$/m
  )
  expect(scrape).toMatch(
    /^http_server_request_duration_bucket\{.*le="\+Inf"\} \d+$/m
  )
  for (const privateValue of [
    "/api/*",
    cancelPath,
    bookerName,
    email,
    encodeURIComponent(email),
  ]) {
    expect(scrape).not.toContain(privateValue)
  }
})
