// Fails when an alert in a PrometheusRule under rules/ has no alert_rule_test (promtool reports no coverage):
// `bun run check-alert-tests`. The summary line also goes to $GITHUB_STEP_SUMMARY when it is set.
import { appendFileSync, readdirSync, readFileSync } from "node:fs"

import { parse } from "yaml"

interface RulesOrTests {
  spec?: { groups: { rules: { alert?: string }[] }[] }
  tests?: { alert_rule_test?: { alertname: string }[] }[]
}

const rulesDir = new URL("./rules/", import.meta.url)
const docs = readdirSync(rulesDir)
  .filter((file) => file.endsWith(".yaml"))
  .map(
    (file) =>
      parse(readFileSync(new URL(file, rulesDir), "utf8")) as RulesOrTests
  )

const alerts = docs
  .flatMap((doc) => doc.spec?.groups ?? [])
  .flatMap((group) => group.rules.flatMap((rule) => rule.alert ?? []))
const tested = new Set(
  docs
    .flatMap((doc) => doc.tests ?? [])
    .flatMap((test) => test.alert_rule_test ?? [])
    .map((test) => test.alertname)
)

const untested = alerts.filter((alert) => !tested.has(alert))
const covered = alerts.length - untested.length
const summary = `alert tests: ${covered}/${alerts.length} (${Math.round((covered / alerts.length) * 100)}%)`
console.log(summary)
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`)

if (untested.length > 0) {
  console.error(`No alert_rule_test for: ${untested.join(", ")}`)
  process.exit(1)
}
