- tollbooth-dpyc 0.140.0 → 0.141.0, with the `telemetry` extra beside `nostr`.
  Optional `[telemetry]` records request-driven OpenTelemetry metrics in
  process: paid-tool calls, duration, sats debited and debit denials;
  per-minute and hourly demand; LLM token usage and duration; upstream HTTP
  duration by host; Neon query duration; async-job runs and duration; and
  process CPU, RSS, and start time. `service_status` publishes
  `telemetry_version` 1 and a compact `telemetry` snapshot. An OTLP push
  runs only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. 0.141.0 also adds
  the shared Neon SQL-over-HTTP client at `tollbooth.neon_http`.
