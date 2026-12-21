import { randomUUID } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { supportsForms } from "../mcp/human-approval.js";
import type { MurmurApplication } from "../mcp/murmur-application.js";
import type { RequestObservation } from "../observability/request-observation.js";
import { logSafeError } from "../safe-errors.js";
import { SSE_KEEP_ALIVE_MS } from "./http-config.js";
import type { HttpMaterializationBudget } from "./http-materialization-budget.js";
import { jsonResponse } from "./http-request.js";
import type { HostedApplicationRequest } from "./murmur-application-factory.js";
import type { RemoteSession } from "./remote-session.js";
import type { HttpRequestIdAdmission } from "./request-id-admission.js";
import type { SessionAdmission, SessionAdmissionController } from "./session-admission.js";
import type {
  RemoteSessionInvalidator,
  SessionAuthorizationEpoch,
} from "./session-invalidation.js";

type McpExchange = {
  readonly applicationFactory: (input: HostedApplicationRequest) => Promise<MurmurApplication>;
  readonly input: HostedApplicationRequest;
  readonly invalidator: RemoteSessionInvalidator;
  readonly materialization: HttpMaterializationBudget;
  readonly now: number;
  readonly observation: RequestObservation;
  readonly parsedBody: unknown;
  readonly principalIdentity: string;
  readonly request: Request;
  readonly requestIds: HttpRequestIdAdmission;
  readonly sessionAdmission: SessionAdmissionController;
  readonly sessions: Map<string, RemoteSession>;
  readonly statelessHttp: boolean;
  readonly tenantId: string | null;
};

// Only a privileged client that can answer a human approval challenge needs to
// correlate a second POST with the in-flight tool call. No standalone GET is needed.
function needsApprovalSession({ input, parsedBody, request }: McpExchange): boolean {
  return (
    request.headers.get("x-murmur-approval-session") === "1" &&
    input.authenticator.controlPlane !== null &&
    (input.principal.kind !== "tenant" || input.principal.role === "tenant_admin") &&
    isInitializeRequest(parsedBody) &&
    supportsForms(parsedBody.params.capabilities)
  );
}

export async function startMcpExchange(exchange: McpExchange): Promise<Response> {
  const { input, invalidator, observation, tenantId }: McpExchange = exchange;
  const retain: boolean = !exchange.statelessHttp || needsApprovalSession(exchange);
  const epoch: SessionAuthorizationEpoch = invalidator.capture(tenantId, input.principal.tokenId);
  let admission: SessionAdmission | null = null;
  try {
    if (retain) {
      admission = await exchange.sessionAdmission.reserveReplacingOldest(tenantId);
      if (admission.kind === "rejected") {
        observation.recordSessionCapacity("rejected", admission.scope);
        return jsonResponse(503, {
          error:
            admission.scope === "global"
              ? "MCP session capacity reached"
              : "Tenant MCP session capacity reached",
        });
      }
      observation.recordSessionCapacity(
        "allowed",
        tenantId === null ? "global" : "global_and_tenant",
      );
    }
    return await dispatch(exchange, epoch, retain);
  } finally {
    invalidator.release(epoch);
    if (admission !== null && admission.kind === "admitted") admission.release();
  }
}

async function dispatch(
  exchange: McpExchange,
  epoch: SessionAuthorizationEpoch,
  retain: boolean,
): Promise<Response> {
  const { input, invalidator, observation, request, sessions }: McpExchange = exchange;
  const transport: WebStandardStreamableHTTPServerTransport =
    new WebStandardStreamableHTTPServerTransport(
      retain
        ? { keepAliveMs: SSE_KEEP_ALIVE_MS, sessionIdGenerator: randomUUID }
        : { enableJsonResponse: true },
    );
  const application: MurmurApplication = await exchange.applicationFactory(input);
  let retained: boolean = false;
  try {
    transport.onclose = (): void => {
      if (transport.sessionId !== undefined) sessions.delete(transport.sessionId);
    };
    await application.server.connect(transport);
    if (request.signal.aborted) return jsonResponse(408, { error: "HTTP request cancelled" });
    // Application construction reads entitlement asynchronously. Never dispatch a tool
    // with a principal or tool matrix that changed while it was being built.
    if (invalidator.changed(epoch)) {
      return jsonResponse(409, {
        error: "MCP session authorization changed during initialization; retry",
      });
    }
    const response: Response = await exchange.materialization.handle(
      async (): Promise<Response> =>
        await exchange.requestIds.handle(transport, request, exchange.parsedBody),
    );
    const id: string | undefined = transport.sessionId;
    if (id === undefined) return response;
    if (invalidator.changed(epoch)) {
      if (response.body !== null) await response.body.cancel();
      return jsonResponse(409, {
        error: "MCP session authorization changed during initialization; retry",
      });
    }
    observation.recordSession(id);
    observation.recordSessionLookup("found");
    sessions.set(id, {
      activeResponses: 0,
      application,
      lastSeenAt: exchange.now,
      principalIdentity: exchange.principalIdentity,
      tenantId: exchange.tenantId,
      tokenId: input.principal.tokenId,
      transport,
    });
    retained = true;
    return response;
  } finally {
    // JSON mode resolves only after the SDK has serialized the entire response.
    // Response capacity and byte reservations remain charged through output drain.
    if (!retained) {
      try {
        await application.close();
      } catch (error: unknown) {
        logSafeError("Murmur MCP request shutdown failed", error);
      }
    }
  }
}
