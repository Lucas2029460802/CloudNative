// Checks the Lab 3 monitoring stack end to end: every API pod is an up target, the alert rules are loaded and
// healthy, and ApiUnderReplicated fires and clears again. Needs kubectl pointed at the cluster and a port-forward:
// `kubectl -n monitoring port-forward svc/prometheus-operated 9090`, then
// `PROM_URL=http://localhost:9090 bun run check-monitoring`.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

import { parse } from "yaml"

const promUrl = process.env.PROM_URL ?? "http://localhost:9090"

function kubectl(...args: string[]) {
  return execFileSync("kubectl", ["-n", "venue-booking", ...args], {
    encoding: "utf8",
  }).trim()
}

async function prometheus<T>(path: string) {
  const response = await fetch(`${promUrl}/api/v1/${path}`)
  const body = (await response.json()) as {
    status: string
    error?: string
    data: T
  }
  if (body.status !== "success")
    throw new Error(`${path}: ${body.error ?? response.statusText}`)
  return body.data
}

// Polls until check() reports no problem, or fails with the last problem after the deadline.
async function waitFor(
  what: string,
  minutes: number,
  check: () => Promise<string | undefined>
) {
  const deadline = Date.now() + minutes * 60_000
  for (;;) {
    const problem = await check()
    if (!problem) return console.log(`ok: ${what}`)
    if (Date.now() > deadline) throw new Error(`${what}: ${problem}`)
    await sleep(5000)
  }
}

async function underReplicatedState() {
  const { alerts } = await prometheus<{
    alerts: { labels: { alertname: string }; state: string }[]
  }>("alerts")
  return alerts.find(({ labels }) => labels.alertname === "ApiUnderReplicated")
    ?.state
}

const replicas = Number(
  kubectl("get", "deploy/api", "-o", "jsonpath={.spec.replicas}")
)
await waitFor(`${replicas} API targets up`, 3, async () => {
  const { activeTargets } = await prometheus<{
    activeTargets: { scrapePool: string; health: string }[]
  }>("targets?state=active")
  const api = activeTargets.filter(
    ({ scrapePool }) => scrapePool === "serviceMonitor/monitoring/api/0"
  )
  const up = api.filter(({ health }) => health === "up").length
  return up === replicas && api.length === replicas
    ? undefined
    : `${up} of ${api.length} up`
})

const alerts = (
  parse(
    readFileSync(new URL("./rules/venue-booking.yaml", import.meta.url), "utf8")
  ) as { spec: { groups: { rules: { alert?: string }[] }[] } }
).spec.groups.flatMap((group) =>
  group.rules.flatMap((rule) => rule.alert ?? [])
)
await waitFor(
  `${alerts.length} alert rules loaded and healthy`,
  3,
  async () => {
    const { groups } = await prometheus<{
      groups: { rules: { name: string; health: string }[] }[]
    }>("rules?type=alert")
    const healthy = new Set(
      groups
        .flatMap((group) => group.rules)
        .filter(({ health }) => health === "ok")
        .map(({ name }) => name)
    )
    const missing = alerts.filter((alert) => !healthy.has(alert))
    return missing.length > 0
      ? `missing or unhealthy: ${missing.join(", ")}`
      : undefined
  }
)

// Scaling down lowers the desired count as well, so it never fires the alert. Instead add one pod that
// minReadySeconds keeps unavailable for 5 minutes, which leaves available below desired.
const minReadySeconds = kubectl(
  "get",
  "deploy/api",
  "-o",
  "jsonpath={.spec.minReadySeconds}"
)
try {
  kubectl("patch", "deploy/api", "-p", '{"spec":{"minReadySeconds":300}}')
  kubectl("scale", "deploy/api", `--replicas=${replicas + 1}`)
  await waitFor("ApiUnderReplicated firing", 4, async () => {
    const state = await underReplicatedState()
    return state === "firing" ? undefined : `state ${state ?? "inactive"}`
  })
} finally {
  kubectl("scale", "deploy/api", `--replicas=${replicas}`)
  kubectl(
    "patch",
    "deploy/api",
    "-p",
    JSON.stringify({
      spec: { minReadySeconds: Number(minReadySeconds) || null },
    })
  )
  kubectl("rollout", "status", "deploy/api", "--timeout=3m")
}
await waitFor("ApiUnderReplicated cleared", 4, async () => {
  const state = await underReplicatedState()
  return state ? `state ${state}` : undefined
})
