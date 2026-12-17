// Splits coverage/coverage-summary.json (from `bun run test:coverage`) by workspace package. Prints a Markdown table
// and writes one shields.io endpoint badge per package, plus the overall one, to coverage/badges/:
// `node scripts/coverage-badges.ts`.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"

type Metric = "lines" | "statements" | "branches" | "functions"
type Counts = Record<Metric, { covered: number; total: number }>

const metrics: Metric[] = ["lines", "statements", "branches", "functions"]
const packages = [
  { name: "api", label: "API", dir: "apps/api/" },
  { name: "web", label: "web", dir: "apps/web/" },
  { name: "contracts", label: "contracts", dir: "packages/contracts/" },
]

const summary = JSON.parse(
  readFileSync("coverage/coverage-summary.json", "utf8")
) as Record<string, Counts> & { total: Counts }

const sum = (files: Counts[]) =>
  Object.fromEntries(
    metrics.map((m) => [
      m,
      {
        covered: files.reduce((n, f) => n + f[m].covered, 0),
        total: files.reduce((n, f) => n + f[m].total, 0),
      },
    ])
  ) as Counts

const pct = ({ covered, total }: { covered: number; total: number }) =>
  total === 0 ? 100 : Math.round((covered / total) * 1000) / 10

const rows = [
  { name: "", label: "overall", counts: summary.total },
  ...packages.map((p) => ({
    ...p,
    counts: sum(
      Object.entries(summary)
        .filter(([file]) => file.replaceAll("\\", "/").includes(`/${p.dir}`))
        .map(([, counts]) => counts)
    ),
  })),
]

mkdirSync("coverage/badges", { recursive: true })
console.log(`| | ${metrics.join(" | ")} |`)
console.log(`| --- |${" --: |".repeat(metrics.length)}`)
for (const { name, label, counts } of rows) {
  console.log(
    `| ${label} | ${metrics.map((m) => `${pct(counts[m])}%`).join(" | ")} |`
  )
  const lines = pct(counts.lines)
  writeFileSync(
    `coverage/badges/coverage${name && `-${name}`}.json`,
    JSON.stringify({
      schemaVersion: 1,
      label: name ? `${label} coverage` : "coverage",
      message: `${lines}%`,
      color: lines >= 80 ? "brightgreen" : lines >= 60 ? "yellow" : "red",
    })
  )
}
