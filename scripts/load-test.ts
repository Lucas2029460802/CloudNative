import { check, sleep } from "k6"
import http from "k6/http"
import type { Options } from "k6/options"

export const options: Options = {
  stages: [
    { duration: "30s", target: 9 },
    { duration: "7m", target: 9 },
    { duration: "30s", target: 0 },
  ],
  noConnectionReuse: true,
  thresholds: {
    checks: ["rate>0.99"],
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<1000"],
  },
}

interface Venue {
  id: number
  openTime: string
  status: string
}

const baseUrl = __ENV.BASE_URL ?? "http://api:3000/api"
const params = { timeout: "5s" }
const jsonParams = {
  ...params,
  headers: { "Content-Type": "application/json" },
}
const DAY = 24 * 3600e3

const pad = (n: number) => String(n).padStart(2, "0")

function toTime(minutes: number) {
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`
}

export function setup() {
  const venues = http
    .get(`${baseUrl}/venues`, params)
    .json() as unknown as Venue[]
  // Cancelled slots are free again, so offsets only need to differ between concurrent VUs and runs.
  const runOffset = 1 + (Math.floor(Date.now() / 60e3) % 1000)
  return {
    runOffset,
    venues: venues.filter((venue) => venue.status === "open"),
  }
}

export default function ({ runOffset, venues }: ReturnType<typeof setup>) {
  const venue = venues[__VU % venues.length]!
  const days = runOffset + __VU + 10 * __ITER
  // The API books in Asia/Shanghai (UTC+8), so shift before taking the date.
  const date = new Date(Date.now() + 8 * 3600e3 + days * DAY)
    .toISOString()
    .slice(0, 10)
  const [hours, minutes] = venue.openTime.split(":").map(Number)
  const start = hours! * 60 + minutes! + 30
  const body = JSON.stringify({
    venueId: venue.id,
    bookerName: `load-vu${__VU}`,
    attendeeCount: 1,
    date,
    startTime: toTime(start),
    endTime: toTime(start + 30),
    purpose: "k6 load test",
  })

  const list = http.get(`${baseUrl}/venues`, params)
  check(list, { "venues listed": (r) => r.status === 200 })

  const created = http.post(`${baseUrl}/reservations`, body, jsonParams)
  const ok = check(created, { "booking created": (r) => r.status === 201 })
  if (!ok) {
    sleep(1)
    return
  }

  if (__ITER % 3 === 0) {
    // The repeated booking must conflict, so only 409 is an expected status.
    const repeated = http.post(`${baseUrl}/reservations`, body, {
      ...jsonParams,
      responseCallback: http.expectedStatuses(409),
    })
    check(repeated, {
      "repeat conflicts": (r) =>
        r.status === 409 && r.json("code") === "RESERVATION_CONFLICT",
    })
  }

  const cancelled = http.post(
    `${baseUrl}/reservations/${created.json("id")}/cancel`,
    null,
    { ...params, tags: { name: "POST /reservations/{id}/cancel" } }
  )
  check(cancelled, { "booking cancelled": (r) => r.status === 200 })
  sleep(1)
}
