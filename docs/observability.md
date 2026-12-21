# Observability

Murmur emits one structured completion event for every hosted HTTP request and can export bounded
OpenTelemetry server spans. The contract prioritizes safe correlation and failure diagnosis without
recording agent messages or credentials.

## Structured logs

Logs are newline-delimited JSON on stdout (`INFO`) or stderr (`ERROR`). `MURMUR_LOG_LEVEL` accepts
`info` (the default) or `off`. Any other value fails hosted startup. Do not disable logs in production
unless the platform supplies an equivalent audited request event.

Every record contains:

- `timestamp`, `severity`, `event`, and `message`;
- `service`, `service_version`, `runtime`, and `runtime_version`;
- `environment`, `region`, `instance_id`, and `commit_sha`;
- a server-generated `request_id`, with `trace_id` and `span_id` when tracing is enabled.

The `http.request.completed` event records duration, method, normalized route, status, outcome, MCP
method/tool, principal kind, tenant/role after authentication, and independent origin, credential,
authentication, request/stream capacity, rate-limit, session lookup, and session capacity outcomes.
A `response_finish` field distinguishes completed, cancelled, failed, and bodyless responses;
`stream_rotated` records application-directed SSE rotation without exposing the session identifier.
On the managed endpoint a GET to `/mcp` normally records 405 without authentication or stream
admission. Expect no stream rotation and no session lookup for ordinary stateless POSTs.
A validated client `x-request-id` is retained separately as `client_request_id`; it never replaces
the server ID.
Server errors use severity `ERROR`; successful and client-rejected requests use `INFO`.
Authentication admission records `authentication_capacity_scope` as `credential`, `tenant`, or
`global` for capacity rejections and null otherwise. Credential and tenant throttling returns HTTP
429 with `outcome: client_error` at `INFO`; global exhaustion remains HTTP 503 with
`outcome: server_error` at `ERROR`. Both retain `authentication_capacity: rejected` and
`Retry-After: 1`. This applies to MCP and OAuth token authentication. The scope is a closed set;
no credential or tenant admission key is logged. See [credential admission](credential-admission.md)
for queue, cancellation, and retry behavior.
Standalone stream admission distinguishes caller quotas from process exhaustion. Exceeding
`MURMUR_MAX_ACTIVE_STREAMS_PER_PRINCIPAL` or `MURMUR_MAX_ACTIVE_STREAMS_PER_TENANT` returns HTTP
429, logs `stream_capacity: rejected` with `outcome: client_error`, and does not count as an HTTP
5xx server failure. These quotas take precedence when the global pool is also full. A caller
within its quotas receives HTTP 503 when `MURMUR_MAX_ACTIVE_STREAMS` is exhausted; that rejection
remains an `ERROR` with `outcome: server_error`. Both responses retain the fixed
`MCP stream capacity reached` message, `Cache-Control: no-store`, and `Retry-After: 1`.
Limits and stream rotation are unchanged. Clients should close unused sessions to release
their standalone streams; retrying a full quota does not increase its allowance. Diagnose
repeated quota rejections alongside active client sessions rather than raising the server-error
alert threshold. Requests and inbox reads remain available within their independent limits.

Completion occurs when the response body closes, errors, or is cancelled, so duration and capacity
release describe the actual streaming lifecycle. `/health` is logged but not traced.

## Data safety

Logs and spans never include authorization headers, token material, database URLs, request or
response bodies, message content, arbitrary query values, raw session IDs, or exception messages.
Validated sessions are represented by a one-way truncated SHA-256 correlation hash. Routes are from
a closed set, error classes are allowlisted, and operational failures retain only a fixed context
plus that class. String fields pass through credential and URL redaction before output and again
before trace export as defense in depth.

Startup configuration and hosted database contract failures use stable, specific `error_class`
values. Operators can distinguish invalid logging, telemetry, database TLS, hosted authentication,
tenant contract, migration, and runtime-role failures without recording the rejected value or an
exception message.

Do not add free-form user input as a field. New values must have a bounded format and cardinality,
a documented diagnostic purpose, a test proving redaction, and the same safe representation in logs
and traces. Treat observability output as sensitive operational metadata even after redaction.

## OpenTelemetry traces

Tracing is opt-in:

```dotenv
MURMUR_TELEMETRY_ENABLED=1
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://collector.example/v1/traces
MURMUR_TELEMETRY_EXPORT_TIMEOUT_MS=4000
```

You may set `OTEL_EXPORTER_OTLP_ENDPOINT` instead; Murmur appends `/v1/traces`. The endpoint must use
HTTPS except for `http://localhost` or `http://127.0.0.1`. Only OTLP HTTP/protobuf is supported.
Export timeout must be an integer from 100 through 5000 milliseconds.

Each non-health request creates a new root `SERVER` span named with the method and normalized route.
Murmur intentionally ignores inbound trace context: an untrusted client cannot forge audit
correlation, attach work to another tenant's trace, or suppress sampling through a remote parent.
Attributes mirror the safe completion fields under the `murmur.*` namespace plus standard HTTP
method, route, status, service, version, and deployment environment attributes.

Lifecycle registration also emits the structured `agent.repository_divergence` event when one
stable identity reports a different repository while another session is still live. Alert on a
sustained increase and inspect the registering clients; the event contains no repository, agent,
tenant, session, message, or other caller-derived fields.

The exporter queue holds at most 1,024 spans, batches at most 256, and schedules at five-second
intervals. Span attributes, values, events, and links have explicit limits. Provider shutdown is
bounded by the configured export timeout plus 250 milliseconds. A flush failure emits the safe
`telemetry.shutdown.failed` event but does not turn an otherwise graceful service shutdown into an
abnormal exit.

## Deployment context

Set these values explicitly outside Cloud Run when available:

| Variable | Fallback |
| --- | --- |
| `MURMUR_ENVIRONMENT` | `NODE_ENV`, then `development` |
| `MURMUR_REGION` | Cloud region variables, then `unknown` |
| `MURMUR_COMMIT_SHA` | `GITHUB_SHA`, then `unknown` |

Cloud Run supplies revision/host context through `K_REVISION` and `HOSTNAME`. Release version comes
from `package.json`; runtime version comes from Bun.

## Operational diagnosis

Start with `request_id`, then correlate `trace_id` where enabled. Diagnose in admission order:
origin, credential presence/recognition, authentication capacity/result, principal/tenant identity,
request, stream, and rate gates, session lookup/capacity, MCP method/tool, status, and duration. Compare error
rate and latency by normalized route and gate; avoid dashboards that group by request, trace, session,
or tenant identifiers.

A readiness failure or startup error has no request completion event. Inspect the fixed safe startup
message and deployment revision, then validate environment configuration and database reachability.
Every application response includes `x-request-id`. An HTML error without that header and without a
matching completion event originated before the Murmur router; correlate the time window with the
hosting platform's request and instance-capacity logs instead of treating it as an application
error body.
See [hosted-deployment.md](hosted-deployment.md) for rollout and rollback.
