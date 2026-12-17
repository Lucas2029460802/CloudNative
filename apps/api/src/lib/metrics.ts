import type { Meter } from "@opentelemetry/api"
import {
  PrometheusExporter,
  PrometheusSerializer,
} from "@opentelemetry/exporter-prometheus"
import { HostMetrics } from "@opentelemetry/host-metrics"
import {
  AggregationType,
  createAllowListAttributesProcessor,
  MeterProvider,
} from "@opentelemetry/sdk-metrics"

export function createMetrics() {
  const exporter = new PrometheusExporter({
    host: "0.0.0.0",
    port: 9464,
    endpoint: "/metrics",
    preventServerStart: true,
    withoutScopeInfo: true,
  })
  const meterProvider = new MeterProvider({
    readers: [exporter],
    views: [
      {
        instrumentName: "http.server.request.duration",
        // The default buckets start at 5 ms, too coarse for this API's typical replies.
        aggregation: {
          type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
          options: {
            boundaries: [
              0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5,
              5,
            ],
          },
        },
        // Hono attaches service.version even when it is unset.
        attributesProcessors: [
          createAllowListAttributesProcessor([
            "http.route",
            "http.request.method",
            "http.response.status_code",
            "error.type",
            "service.name",
          ]),
        ],
      },
    ],
  })
  new HostMetrics({
    meterProvider,
    metricGroups: ["process.cpu", "process.memory"],
  }).start()
  return { exporter, meterProvider }
}

export async function collectPrometheusMetrics(exporter: PrometheusExporter) {
  const { resourceMetrics } = await exporter.collect()
  // Match the HTTP exporter with instrumentation scope labels disabled.
  return new PrometheusSerializer(
    undefined,
    false,
    undefined,
    false,
    true
  ).serialize(resourceMetrics)
}

export function createBusinessMetrics(meter: Meter) {
  const metrics = {
    created: meter.createCounter("venue.reservations.created", {
      unit: "{reservation}",
    }),
    conflicts: meter.createCounter("venue.reservations.conflicts", {
      unit: "{reservation}",
    }),
    cancelled: meter.createCounter("venue.reservations.cancelled", {
      unit: "{reservation}",
    }),
  }
  for (const counter of Object.values(metrics)) counter.add(0)
  return metrics
}
