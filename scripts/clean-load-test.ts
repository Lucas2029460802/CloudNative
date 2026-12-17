// Deletes the reservations the k6 load test leaves behind (it books and then cancels each one, about 13,000 per run),
// so the Reservations page does not have to list them: `bun run load:clean`.
import { spawnSync } from "node:child_process"

const sql =
  "DELETE FROM reservations WHERE purpose = 'k6 load test' AND status = 'cancelled'"
const result = spawnSync(
  "kubectl",
  [
    "-n",
    "venue-booking",
    "exec",
    "postgres-0",
    "--",
    "sh",
    "-c",
    `psql -U "\${POSTGRES_USER:-postgres}" -d "$POSTGRES_DB" -c "${sql}"`,
  ],
  { stdio: "inherit" }
)
process.exit(result.status ?? 1)
