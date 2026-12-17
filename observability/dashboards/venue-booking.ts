// Generates venue-booking.json next to this file: `bun run dashboard`.
import { writeFileSync } from "node:fs"
import {
  DashboardBuilder,
  FieldColorBuilder,
  FieldColorModeId,
  RowBuilder,
  ThresholdsConfigBuilder,
  ThresholdsMode,
} from "@grafana/grafana-foundation-sdk/dashboard"
import type { DynamicConfigValue } from "@grafana/grafana-foundation-sdk/dashboard"
import {
  GraphDrawStyle,
  GraphGradientMode,
  GraphThresholdsStyleConfigBuilder,
  GraphThresholdsStyleMode,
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

const fixedColor = (color: string): DynamicConfigValue => ({
  id: "color",
  value: { mode: "fixed", fixedColor: color },
})
const dashed: DynamicConfigValue = {
  id: "custom.lineStyle",
  value: { fill: "dash", dash: [10, 10] },
}

interface Series {
  expr: string
  legend: string
}

interface Options {
  title: string
  unit: string
  w: number
  h: number
  series: Series[]
  extra?: (panel: PanelBuilder) => PanelBuilder
}

// Grafana wants unique panel ids; a counter keeps them stable between runs.
let nextId = 1
const row = (title: string) => new RowBuilder(title).id(nextId++)

const timeseries = ({ title, unit, w, h, series, extra }: Options) => {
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
        .displayMode(
          series.length > 1 ? LegendDisplayMode.Table : LegendDisplayMode.List
        )
        .placement(LegendPlacement.Bottom)
        .calcs(["lastNotNull", "max"])
    )
  for (const { expr, legend } of series) {
    panel.withTarget(new DataqueryBuilder().expr(expr).legendFormat(legend))
  }
  return extra ? extra(panel) : panel
}

const count = `${H}_count{${A}}`
const errorRatio = (code: string) =>
  `(sum(rate(${H}_count{${A},http_response_status_code${code}}${W})) or vector(0)) / sum(rate(${count}${W}))`
const reportJobs = (metric: string) =>
  `count(${metric}{${J},condition="true"}==1) or vector(0)`
const workloadMetric = (metric: string) => `${metric}{${N}}`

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
      h: 8,
      series: [{ expr: `sum by(pod)(rate(${count}${W}))`, legend: "{{pod}}" }],
    })
  )
  .withPanel(
    timeseries({
      title: "Responses by status",
      unit: "reqps",
      w: 12,
      h: 8,
      series: [
        {
          expr: `sum by(http_response_status_code)(rate(${count}${W}))`,
          legend: "{{http_response_status_code}}",
        },
      ],
    })
  )
  .withRow(row("Errors & latency"))
  .withPanel(
    timeseries({
      title: "Error ratio",
      unit: "percentunit",
      w: 12,
      h: 8,
      series: [
        { expr: errorRatio('="409"'), legend: "409" },
        { expr: errorRatio('=~"5.."'), legend: "5xx" },
      ],
      extra: (panel) =>
        panel
          .overrideByName("409", [fixedColor(AMBER)])
          .overrideByName("5xx", [fixedColor(RED)])
          // Dashed line at the 5% ApiHigh5xx alert threshold.
          .thresholdsStyle(
            new GraphThresholdsStyleConfigBuilder().mode(
              GraphThresholdsStyleMode.Dashed
            )
          )
          .thresholds(
            new ThresholdsConfigBuilder().mode(ThresholdsMode.Absolute).steps([
              { value: null, color: "transparent" },
              { value: 0.05, color: "red" },
            ])
          ),
    })
  )
  .withPanel(
    timeseries({
      title: "P95 latency by route",
      unit: "s",
      w: 12,
      h: 8,
      series: [
        {
          expr: `histogram_quantile(0.95, sum by(le,http_route)(rate(${H}_bucket{${A}}${W})))`,
          legend: "{{http_route}}",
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
      h: 7,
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
          .overrideByName("Cancelled", [fixedColor(GREY)]),
    })
  )
  .withRow(row("Resources"))
  .withPanel(
    timeseries({
      title: "Pod CPU (cores)",
      unit: "short",
      w: 12,
      h: 8,
      series: [
        {
          expr: `sum by(pod)(rate(container_cpu_usage_seconds_total{${N},container!="",image!=""}${W}))`,
          legend: "{{pod}}",
        },
      ],
    })
  )
  .withPanel(
    timeseries({
      title: "Pod memory",
      unit: "bytes",
      w: 12,
      h: 8,
      series: [
        {
          expr: `sum by(pod)(container_memory_working_set_bytes{${N},container!="",image!=""})`,
          legend: "{{pod}}",
        },
      ],
    })
  )
  .withRow(row("Workloads"))
  .withPanel(
    timeseries({
      title: "Replicas desired vs available",
      unit: "short",
      w: 12,
      h: 8,
      series: [
        {
          expr: workloadMetric("kube_deployment_spec_replicas"),
          legend: "{{deployment}} desired",
        },
        {
          expr: workloadMetric("kube_deployment_status_replicas_available"),
          legend: "{{deployment}} available",
        },
        {
          expr: workloadMetric("kube_statefulset_replicas"),
          legend: "{{statefulset}} desired",
        },
        {
          expr: workloadMetric("kube_statefulset_status_replicas_ready"),
          legend: "{{statefulset}} ready",
        },
      ],
      extra: (panel) =>
        panel
          .lineInterpolation(LineInterpolation.StepAfter)
          .overrideByRegexp("/desired/", [fixedColor(GREY), dashed]),
    })
  )
  .withPanel(
    timeseries({
      title: "DaemonSet desired vs ready",
      unit: "short",
      w: 6,
      h: 8,
      series: [
        {
          expr: workloadMetric(
            "kube_daemonset_status_desired_number_scheduled"
          ),
          legend: "{{daemonset}} desired",
        },
        {
          expr: workloadMetric("kube_daemonset_status_number_ready"),
          legend: "{{daemonset}} ready",
        },
      ],
      extra: (panel) =>
        panel
          .lineInterpolation(LineInterpolation.StepAfter)
          .overrideByRegexp("/desired/", [fixedColor(GREY), dashed]),
    })
  )
  .withPanel(
    timeseries({
      title: "Pod restarts",
      unit: "short",
      w: 6,
      h: 8,
      series: [
        {
          expr: `sum by(pod)(kube_pod_container_status_restarts_total{${N}})`,
          legend: "{{pod}}",
        },
      ],
    })
  )
  .withRow(row("Background jobs"))
  .withPanel(
    timeseries({
      title: "Report Jobs",
      unit: "short",
      w: 12,
      h: 8,
      series: [
        { expr: reportJobs("kube_job_complete"), legend: "Complete" },
        { expr: reportJobs("kube_job_failed"), legend: "Failed" },
      ],
      extra: (panel) =>
        panel
          .lineInterpolation(LineInterpolation.StepAfter)
          .overrideByName("Complete", [fixedColor(GREEN)])
          .overrideByName("Failed", [fixedColor(RED)]),
    })
  )
  .withPanel(
    timeseries({
      title: "CronJob time since last schedule",
      unit: "s",
      w: 12,
      h: 8,
      series: [
        {
          expr: `time() - kube_cronjob_status_last_schedule_time{${N},cronjob="venue-report"}`,
          legend: "venue-report",
        },
      ],
    })
  )

writeFileSync(
  new URL("./venue-booking.json", import.meta.url),
  JSON.stringify(dashboard.build(), null, 2)
)
