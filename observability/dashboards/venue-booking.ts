// Generates venue-booking.json next to this file: `bun run dashboard`.
import { writeFileSync } from "node:fs"
import {
  DashboardBuilder,
  FieldColorBuilder,
  FieldColorModeId,
  RowBuilder,
} from "@grafana/grafana-foundation-sdk/dashboard"
import type { DynamicConfigValue } from "@grafana/grafana-foundation-sdk/dashboard"
import {
  GraphDrawStyle,
  GraphGradientMode,
  LegendDisplayMode,
  LegendPlacement,
  LineInterpolation,
  TooltipDisplayMode,
  VisibilityMode,
  VizLegendOptionsBuilder,
  VizTooltipOptionsBuilder,
} from "@grafana/grafana-foundation-sdk/common"
import { DataqueryBuilder } from "@grafana/grafana-foundation-sdk/prometheus"
import { PanelBuilder } from "@grafana/grafana-foundation-sdk/timeseries"

const N = 'namespace="venue-booking"'
const A = `${N},service="api"`
const H = "http_server_request_duration"
const W = "[$__rate_interval]"
const J = `${N},job_name=~"venue-report-.*"`

const GREEN = "#2E9E6B"
const AMBER = "#E69F00"
const RED = "#D6342C"
const GREY = "#8B95A1"
const ORANGE = "#E8742A"
const BLUE = "#3B7DD8"
const PURPLE = "#8E5CC9"
const TEAL = "#1B9AAA"

const fixedColor = (color: string): DynamicConfigValue => ({
  id: "color",
  value: { mode: "fixed", fixedColor: color },
})
const dashed: DynamicConfigValue = {
  id: "custom.lineStyle",
  value: { fill: "dash", dash: [10, 10] },
}
const noFill: DynamicConfigValue = { id: "custom.fillOpacity", value: 0 }
// Dashed horizontal line at `at`, drawn for the overridden series only.
const thresholdLine = (at: number): DynamicConfigValue[] => [
  { id: "custom.thresholdsStyle", value: { mode: "dashed" } },
  {
    id: "thresholds",
    value: {
      mode: "absolute",
      steps: [
        { value: null, color: "transparent" },
        { value: at, color: "red" },
      ],
    },
  },
]

interface Series {
  expr: string
  legend: string
}

interface Legend {
  placement: LegendPlacement
  calcs: string[]
}
// One table row per pod: needs the side placement and a tall panel (about 8 pods fit in h 10).
const podLegend: Legend = {
  placement: LegendPlacement.Right,
  calcs: ["mean", "max"],
}

interface Options {
  title: string
  unit: string
  w: number
  h: number
  series: Series[]
  legend?: Legend
  decimals?: number
  min?: number
  extra?: (panel: PanelBuilder) => PanelBuilder
}

// Grafana wants unique panel ids; a counter keeps them stable between runs.
let nextId = 1
const row = (title: string) => new RowBuilder(title).id(nextId++)

const timeseries = ({
  title,
  unit,
  w,
  h,
  series,
  legend: legendOptions = {
    placement: LegendPlacement.Bottom,
    calcs: ["lastNotNull", "max"],
  },
  decimals,
  min,
  extra,
}: Options) => {
  const panel = new PanelBuilder()
    .id(nextId++)
    .title(title)
    .datasource({ type: "prometheus", uid: "prometheus" })
    .interval("15s")
    .span(w)
    .height(h)
    .unit(unit)
    .colorScheme(
      new FieldColorBuilder().mode(FieldColorModeId.PaletteClassicByName)
    )
    .drawStyle(GraphDrawStyle.Line)
    .lineWidth(2)
    .fillOpacity(8)
    .gradientMode(GraphGradientMode.None)
    .showPoints(VisibilityMode.Never)
    .spanNulls(false)
    .tooltip(new VizTooltipOptionsBuilder().mode(TooltipDisplayMode.Multi))
    .legend(
      new VizLegendOptionsBuilder()
        .showLegend(true)
        .displayMode(LegendDisplayMode.Table)
        .placement(legendOptions.placement)
        .calcs(legendOptions.calcs)
    )
  if (decimals !== undefined) panel.decimals(decimals)
  if (min !== undefined) panel.min(min)
  for (const { expr, legend } of series) {
    panel.withTarget(new DataqueryBuilder().expr(expr).legendFormat(legend))
  }
  return extra ? extra(panel) : panel
}

const count = `${H}_count{${A}}`
const status = {
  ok: 'http_response_status_code=~"2.."',
  conflict: 'http_response_status_code="409"',
  other4xx: 'http_response_status_code=~"4..",http_response_status_code!="409"',
  serverError: 'http_response_status_code=~"5.."',
}
const rateOf = (matcher: string) =>
  `(sum(rate(${H}_count{${A},${matcher}}${W})) or vector(0))`
// Below 1 req/s the ratio is noise (one failed request out of two reads 50%), so leave a gap.
const errorRatio = (matcher: string) =>
  `${rateOf(matcher)} / (sum(rate(${count}${W})) > 1)`
const statusColors = (panel: PanelBuilder) =>
  panel
    .overrideByName("2xx", [fixedColor(GREEN)])
    .overrideByName("409", [fixedColor(AMBER)])
    .overrideByName("Other 4xx", [fixedColor(ORANGE)])

// Desired and available/ready replicas share one colour per workload; desired is a thin dashed line on top.
const replicaPair = (panel: PanelBuilder, name: string, color: string) =>
  panel
    .overrideByName(`${name} desired`, [
      fixedColor(color),
      dashed,
      noFill,
      { id: "custom.lineWidth", value: 1 },
    ])
    .overrideByName(
      `${name} ${name === "fluent-bit" ? "ready" : "available"}`,
      [fixedColor(color), noFill]
    )

const dashboard = new DashboardBuilder("Venue Booking")
  .uid("venue-booking")
  .tags(["venue-booking"])
  .timezone("browser")
  .time({ from: "now-30m", to: "now" })
  .refresh("15s")

  .withRow(row("Traffic"))
  .withPanel(
    timeseries({
      title: "Request rate by pod",
      unit: "reqps",
      w: 12,
      h: 10,
      series: [{ expr: `sum by(pod)(rate(${count}${W}))`, legend: "{{pod}}" }],
      legend: podLegend,
    })
  )

  .withPanel(
    timeseries({
      title: "Responses by status",
      unit: "reqps",
      w: 12,
      h: 10,
      series: [
        { expr: rateOf(status.ok), legend: "2xx" },
        { expr: rateOf(status.conflict), legend: "409" },
        { expr: rateOf(status.other4xx), legend: "Other 4xx" },
        { expr: rateOf(status.serverError), legend: "5xx" },
      ],
      extra: (panel) =>
        statusColors(panel).overrideByName("5xx", [fixedColor(RED)]),
    })
  )

  .withRow(row("Errors & latency"))
  .withPanel(
    timeseries({
      title: "Error ratio",
      unit: "percentunit",
      w: 12,
      h: 10,
      series: [
        { expr: errorRatio(status.conflict), legend: "409" },
        { expr: errorRatio(status.other4xx), legend: "Other 4xx" },
        { expr: errorRatio(status.serverError), legend: "5xx" },
      ],
      legend: {
        placement: LegendPlacement.Bottom,
        calcs: ["mean", "max"],
      },
      extra: (panel) =>
        statusColors(panel).overrideByName("5xx", [
          fixedColor(RED),
          // Dashed line at the 5% ApiHigh5xx alert threshold; 409 is expected and has no alert.
          ...thresholdLine(0.05),
        ]),
    })
  )

  .withPanel(
    timeseries({
      title: "P95 latency by route",
      unit: "s",
      w: 12,
      h: 10,
      series: [
        {
          expr: `histogram_quantile(0.95, sum by(le,http_request_method,http_route)(rate(${H}_bucket{${A}}${W})))`,
          legend: "{{http_request_method}} {{http_route}}",
        },
      ],
    })
  )

  .withRow(row("Bookings"))
  .withPanel(
    timeseries({
      title: "Booking activity",
      unit: "ops",
      w: 24,
      h: 10,
      series: [
        {
          expr: `sum(rate(venue_reservations_created_total{${A}}${W}))`,
          legend: "Created",
        },
        {
          expr: `sum(rate(venue_reservations_conflicts_total{${A}}${W}))`,
          legend: "Conflicts (409)",
        },
        {
          expr: `sum(rate(venue_reservations_cancelled_total{${A}}${W}))`,
          legend: "Cancelled",
        },
      ],
      extra: (panel) =>
        panel
          .overrideByName("Created", [fixedColor(GREEN)])
          .overrideByName("Conflicts (409)", [fixedColor(AMBER)])
          .overrideByName("Cancelled", [fixedColor(GREY), dashed, noFill]),
    })
  )

  .withRow(row("Resources"))
  .withPanel(
    timeseries({
      title: "Pod CPU (cores)",
      unit: "short",
      w: 12,
      h: 10,
      decimals: 3,
      series: [
        {
          expr: `sum by(pod)(rate(container_cpu_usage_seconds_total{${N},container!="",image!=""}${W}))`,
          legend: "{{pod}}",
        },
      ],
      legend: podLegend,
    })
  )

  .withPanel(
    timeseries({
      title: "Pod memory",
      unit: "bytes",
      w: 12,
      h: 10,
      series: [
        {
          expr: `sum by(pod)(container_memory_working_set_bytes{${N},container!="",image!=""})`,
          legend: "{{pod}}",
        },
      ],
      legend: podLegend,
    })
  )

  .withRow(row("Workloads"))
  .withPanel(
    timeseries({
      title: "Replicas desired vs available",
      unit: "short",
      w: 8,
      h: 18,
      decimals: 0,
      min: 0,
      // Available first, desired last: later series are drawn on top.
      series: [
        {
          expr: `kube_deployment_status_replicas_available{${N}}`,
          legend: "{{deployment}} available",
        },
        {
          expr: `kube_statefulset_status_replicas_available{${N}}`,
          legend: "{{statefulset}} available",
        },
        {
          expr: `kube_deployment_spec_replicas{${N}}`,
          legend: "{{deployment}} desired",
        },
        {
          expr: `kube_statefulset_replicas{${N}}`,
          legend: "{{statefulset}} desired",
        },
      ],
      extra: (panel) =>
        replicaPair(
          replicaPair(
            replicaPair(
              panel
                .fillOpacity(0)
                .lineInterpolation(LineInterpolation.StepAfter),
              "api",
              GREEN
            ),
            "web",
            BLUE
          ),
          "postgres",
          PURPLE
        ),
    })
  )

  .withPanel(
    timeseries({
      title: "DaemonSet desired vs ready",
      unit: "short",
      w: 8,
      h: 18,
      decimals: 0,
      min: 0,
      series: [
        {
          expr: `kube_daemonset_status_number_ready{${N}}`,
          legend: "{{daemonset}} ready",
        },
        {
          expr: `kube_daemonset_status_desired_number_scheduled{${N}}`,
          legend: "{{daemonset}} desired",
        },
      ],
      extra: (panel) =>
        replicaPair(
          panel.fillOpacity(0).lineInterpolation(LineInterpolation.StepAfter),
          "fluent-bit",
          TEAL
        ),
    })
  )

  .withPanel(
    timeseries({
      title: "Pod restarts (current pods)",
      unit: "short",
      w: 8,
      h: 18,
      decimals: 0,
      min: 0,
      series: [
        {
          expr: `sum by(pod)(kube_pod_container_status_restarts_total{${N},pod!~"venue-report-.*"})`,
          legend: "{{pod}}",
        },
      ],
      legend: { placement: LegendPlacement.Bottom, calcs: ["lastNotNull"] },
    })
  )

  .withRow(row("Background jobs"))
  .withPanel(
    timeseries({
      title: "Report Jobs",
      unit: "short",
      w: 12,
      h: 10,
      decimals: 0,
      min: 0,
      series: [
        {
          expr: `sum(kube_job_status_active{${J}}) or vector(0)`,
          legend: "Active",
        },
        {
          expr: `count(kube_job_status_completion_time{${J}} > time() - 300) or vector(0)`,
          legend: "Succeeded (last 5 min)",
        },
        {
          expr: `count((kube_job_status_start_time{${J}} > time() - 300) and on(job_name) (kube_job_failed{${J},condition="true"} == 1)) or vector(0)`,
          legend: "Failed (last 5 min)",
        },
      ],
      extra: (panel) =>
        panel
          .lineInterpolation(LineInterpolation.StepAfter)
          .overrideByName("Active", [fixedColor(BLUE)])
          .overrideByName("Succeeded (last 5 min)", [fixedColor(GREEN)])
          .overrideByName("Failed (last 5 min)", [fixedColor(RED)]),
    })
  )

  .withPanel(
    timeseries({
      title: "CronJob age (every 2 min)",
      unit: "suffix: s",
      w: 12,
      h: 10,
      decimals: 0,
      series: [
        {
          expr: `time() - kube_cronjob_status_last_schedule_time{${N},cronjob="venue-report"}`,
          legend: "Since last schedule",
        },
        {
          expr: `time() - kube_cronjob_status_last_successful_time{${N},cronjob="venue-report"}`,
          legend: "Since last success",
        },
      ],
      extra: (panel) =>
        panel
          .overrideByName("Since last schedule", [fixedColor(BLUE)])
          .overrideByName("Since last success", [
            fixedColor(GREEN),
            // A healthy CronJob stays under its 2 minute schedule; above the line, runs are failing.
            ...thresholdLine(120),
          ]),
    })
  )

writeFileSync(
  new URL("./venue-booking.json", import.meta.url),
  JSON.stringify(dashboard.build(), null, 2)
)
