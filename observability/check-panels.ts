// Runs every dashboard query against Prometheus and fails on errors, empty results or results with no finite sample:
// `PROM_URL=http://localhost:9090 bun run check-panels` (use after load, so the API panels have data).
import { readFileSync } from "node:fs"

interface Target {
  expr: string
}
interface Panel {
  title: string
  targets?: Target[]
}

const promUrl = process.env.PROM_URL ?? "http://localhost:9090"
const dashboard = JSON.parse(
  readFileSync(
    new URL("./dashboards/venue-booking.json", import.meta.url),
    "utf8"
  )
) as {
  panels: Panel[]
}

const end = Math.floor(Date.now() / 1000)
const failures: string[] = []
let checked = 0

for (const panel of dashboard.panels) {
  for (const { expr } of panel.targets ?? []) {
    checked++
    const query = expr.replaceAll("$__rate_interval", "1m")
    const params = new URLSearchParams({
      query,
      start: String(end - 1800),
      end: String(end),
      step: "15",
    })
    try {
      const response = await fetch(`${promUrl}/api/v1/query_range?${params}`)
      const body = (await response.json()) as {
        status: string
        error?: string
        data?: { result: { values: [number, string][] }[] }
      }
      if (!response.ok || body.status !== "success")
        failures.push(`${panel.title}: ${body.error ?? response.statusText}`)
      else if (
        !body.data?.result.some(({ values }) =>
          values.some(([, value]) => Number.isFinite(Number(value)))
        )
      )
        failures.push(`${panel.title}: no finite sample for ${query}`)
    } catch (error) {
      failures.push(
        `${panel.title}: cannot reach ${promUrl} (${error instanceof Error ? error.message : String(error)})`
      )
    }
  }
}

if (failures.length > 0) {
  console.error(
    `${failures.length} of ${checked} queries failed:\n${failures.join("\n")}`
  )
  process.exit(1)
}
console.log(`All ${checked} queries returned data.`)
