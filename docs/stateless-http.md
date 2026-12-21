# Hosted MCP over stateless HTTP

The managed service sets `MURMUR_STATELESS_HTTP=1`. A client sends one JSON-RPC message per
`POST /mcp`, with a bearer token, `Content-Type: application/json` and
`Accept: application/json, text/event-stream`. Send the negotiated `MCP-Protocol-Version` and
any Murmur context headers on subsequent requests. Each call authenticates the credential,
resolves the current tenant and tool set, and validates the supplied context independently.

For ordinary clients, initialization and requests return JSON without `Mcp-Session-Id`.
Notifications such as `notifications/initialized` return HTTP 202. The server closes the
per-request MCP application once the SDK has produced the response. HTTP capacity and byte
budgets remain charged through output delivery. Request IDs correlate only within that
exchange. An old or unknown session ID returns 404. Reinitialize without that header.
Skip session deletion when the server did not issue an ID.

## Inbox delivery

`GET /mcp` returns 405 with `Allow: POST` after origin validation. Stop attempting to open
a standalone SSE connection. Resource listing and reads remain available. The server omits
`resources.subscribe` and `resources.listChanged` and does not install subscription handlers.
Agent identity, leases, messages, receipts and inbox versions remain durable across requests.

Use `get_messages` during active work or read `murmur://inbox/{agent_id}` without acknowledging
messages. For a specific pending reply, `wait_for_messages` waits for up to 25 seconds.
Each wait is an active request. Avoid continuous wait loops. The local encrypted proxy can
still serve explicit stdio subscriptions using repeated bounded remote waits.

Upgrade installed hooks to 0.21.0.1 or later using [the upgrade procedure](upgrading.md).
Versions before 0.21.0.0 require an MCP session ID. Version 0.21.0.1 dispatches at most
three independent reads concurrently after registration, sharing one four-second network
deadline. Encrypted hooks request a content-free inbox summary and skip notices.

## Human approval

All roles use stateless JSON by default, even when the host advertises form elicitation.
For protected mutations, use `murmur admin` 0.21.0.0 or later, or set
`X-Murmur-Approval-Session: 1` on a separate user-controlled connection at initialization.
Only an operator, bootstrap or tenant administrator with MCP form elicitation can opt into a
bounded, credential-bound session. The header grants no authority. A request-scoped event
stream carries the approval challenge on the pending POST. A second POST returns the user's decision. The 120-second approval
deadline and reauthentication still apply. These clients can DELETE their session and
cannot open a GET stream. Ordinary agents remain stateless even when they support forms.
A sessionless call cannot approve a protected mutation.

## Operations

The deployment enables request-based billing and sets both minimum instance counts to zero.
Check the live revision and run the [production canary](hosted-deployment.md#health-and-isolation-canary).
An old revision may finish already-open streams during cutover. Filter observations by revision.
Compare billable instance time and actual costs over similar traffic windows. Idle time between
requests can include scale-down and the next request may incur a cold start.

Self-hosted servers that omit the flag or set it to `0` retain session-based Streamable HTTP,
including subscriptions and bounded SSE rotation. Local stdio is unchanged. To restore
standalone streaming on Cloud Run, switch billing back to instance-based before enabling
streams, update the deployment configuration, and reconnect clients.
