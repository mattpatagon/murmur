import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  type ElicitResult,
  ErrorCode,
  type InitializeResult,
  InitializeResultSchema,
  LATEST_PROTOCOL_VERSION,
  ReadResourceResultSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { InboxOutputSchema } from "../src/domain/contracts.js";
import { TenantId } from "../src/domain/value-objects.js";
import { HostedAuthenticator } from "../src/hosted/authenticator.js";
import type {
  HostedControlPlane,
  HostedPrincipal,
  OperatorPrincipal,
} from "../src/hosted/control-plane.js";
import type { E2eeEntitlementRecord } from "../src/hosted/e2ee-entitlement.js";
import { generateTokenSecret, type HostedTokenSecret } from "../src/hosted/token-secret.js";
import { parseHttpServerConfig } from "../src/http/http-config.js";
import {
  createHostedMurmurApplication,
  type HostedApplicationRequest,
} from "../src/http/murmur-application-factory.js";
import {
  type HttpServerDependencies,
  type MurmurHttpServer,
  startHttpServer,
} from "../src/http-server.js";
import type { MurmurApplication } from "../src/mcp/murmur-application.js";
import { readApprovedHostedResponse } from "./support/hosted-human-approval.js";
import { post } from "./support/hosted-mcp-harness.js";
import {
  initializeRequest,
  JsonRpcEnvelopeSchema,
  postJson,
  requestHeaders,
  testEnvironment,
} from "./support/http-mcp-harness.js";

async function withStatelessServer(
  check: (url: URL) => Promise<void>,
  extra: NodeJS.ProcessEnv = {},
  dependencies: HttpServerDependencies = {},
): Promise<void> {
  const directory: string = mkdtempSync(join(tmpdir(), "murmur-stateless-"));
  try {
    const server: MurmurHttpServer = await startHttpServer(
      {
        ...testEnvironment(join(directory, "messages.db")),
        MURMUR_STATELESS_HTTP: "1",
        ...extra,
      },
      dependencies,
    );
    try {
      await check(server.mcpUrl);
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function jsonReply(response: Response): Promise<unknown> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.has("mcp-session-id")).toBe(false);
  return await response.json();
}

async function expectNoStream(url: URL, headers: Headers): Promise<void> {
  const streamHeaders: Headers = new Headers(headers);
  streamHeaders.set("accept", "text/event-stream");
  const response: Response = await fetch(url, {
    headers: streamHeaders,
    signal: AbortSignal.timeout(5_000),
  });
  try {
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(response.headers.get("content-type") ?? "").not.toContain("text/event-stream");
  } finally {
    if (response.body !== null) await response.body.cancel();
  }
}

test("stateless mode requires an explicit, valid configuration value", (): void => {
  expect(parseHttpServerConfig({}).statelessHttp).toBe(false);
  expect(parseHttpServerConfig({ MURMUR_STATELESS_HTTP: "0" }).statelessHttp).toBe(false);
  expect((): unknown => parseHttpServerConfig({ MURMUR_STATELESS_HTTP: "yes" })).toThrow();
});

test("stateless HTTP refuses idle GET streams and respects the origin policy", async (): Promise<void> => {
  await withStatelessServer(async (url: URL): Promise<void> => {
    await expectNoStream(url, new Headers());
    await expectNoStream(url, requestHeaders());
    const teardown: Response = await fetch(url, { method: "DELETE", headers: requestHeaders() });
    expect(teardown.status).toBe(405);
    expect(teardown.headers.get("allow")).toBe("POST");
    await teardown.text();
    const forbidden: Response = await fetch(url, { headers: { origin: "https://other.test" } });
    expect(forbidden.status).toBe(403);
    await forbidden.text();
  });
});

test("stateless initialization advertises read-only resources and retains no session", async (): Promise<void> => {
  await withStatelessServer(
    async (url: URL): Promise<void> => {
      for (const client of ["remote-test", "murmur-hook"]) {
        const response: Response = await postJson(
          url,
          initializeRequest(1, client, "0.20.2.1"),
          null,
        );
        const initialized: InitializeResult = InitializeResultSchema.parse(
          JsonRpcEnvelopeSchema.parse(await jsonReply(response)).result,
        );
        expect(initialized.capabilities.resources).toEqual({});
        expect(initialized.instructions ?? "").not.toContain("Subscribe to murmur://");
        const ready: Response = await postJson(
          url,
          { jsonrpc: "2.0", method: "notifications/initialized" },
          null,
        );
        expect(ready.status).toBe(202);
        expect(ready.headers.has("mcp-session-id")).toBe(false);
        expect(await ready.text()).toBe("");
      }
      const tools: unknown = await jsonReply(
        await postJson(url, { id: 2, jsonrpc: "2.0", method: "tools/list" }, null),
      );
      expect(JSON.stringify(tools)).toContain('"name":"get_messages"');
    },
    { MURMUR_MAX_SESSIONS: "1" },
  );
});

test("the MCP SDK continues making JSON calls after probing GET", async (): Promise<void> => {
  await withStatelessServer(async (url: URL): Promise<void> => {
    const client: Client = new Client({ name: "stateless-sdk", version: "1" });
    const transport: StreamableHTTPClientTransport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: requestHeaders() },
    });
    const errors: Error[] = [];
    client.onerror = (error: Error): void => {
      errors.push(error);
    };
    try {
      await client.connect(transport);
      expect(transport.sessionId).toBeUndefined();
      expect(await client.ping()).toEqual({});
      expect(
        await client.callTool({
          name: "register_agent",
          arguments: { agent_id: "sdk-user", display_name: "SDK" },
        }),
      ).toMatchObject({ structuredContent: { agent: { agent_id: "sdk-user" } } });
      expect(await client.listResources()).toMatchObject({
        resources: [{ uri: "murmur://inbox/sdk-user" }],
      });
      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  });
});

function toolRequest(name: string, input: Record<string, unknown>): Record<string, unknown> {
  return { id: 1, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: input } };
}

test("independent POSTs use the current context and preserve inbox reads without subscriptions", async (): Promise<void> => {
  await withStatelessServer(async (url: URL): Promise<void> => {
    const agent: string = "stateless-reader";
    const uri: string = `murmur://inbox/${agent}`;
    const register: Record<string, unknown> = toolRequest("register_agent", {
      agent_id: agent,
      display_name: "Reader",
    });
    expect(await jsonReply(await postJson(url, register, null))).toMatchObject({
      result: { structuredContent: { inbox_uri: uri } },
    });
    const headers: Headers = requestHeaders();
    headers.set("x-murmur-branch", "feature/request-context");
    headers.set("x-murmur-client", "codex");
    headers.set("mcp-protocol-version", LATEST_PROTOCOL_VERSION);
    const message: string = "Across stateless requests";
    const sent: Response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(
        toolRequest("send_message", {
          sender_id: agent,
          recipient_id: agent,
          content: message,
        }),
      ),
    });
    expect(await jsonReply(sent)).toMatchObject({
      result: {
        structuredContent: {
          message: {
            context: { branch: "feature/request-context", client: "codex" },
          },
        },
      },
    });
    const resource: Record<string, unknown> = { id: 1, jsonrpc: "2.0", params: { uri } };
    for (const method of ["resources/subscribe", "resources/unsubscribe"]) {
      const response: Response = await postJson(url, { ...resource, method }, null);
      expect(await jsonReply(response)).toMatchObject({
        error: { code: ErrorCode.MethodNotFound },
      });
    }
    const read: Response = await postJson(url, { ...resource, method: "resources/read" }, null);
    const item: ReturnType<typeof ReadResourceResultSchema.parse>["contents"][number] | undefined =
      ReadResourceResultSchema.parse(JsonRpcEnvelopeSchema.parse(await jsonReply(read)).result)
        .contents[0];
    if (item === undefined || !("text" in item)) throw new Error("Expected inbox text");
    expect(InboxOutputSchema.parse(JSON.parse(item.text)).messages).toMatchObject([
      { content: message, sender_id: agent, read_at: null },
    ]);
    const get: Record<string, unknown> = toolRequest("get_messages", {
      agent_id: agent,
      unread_only: true,
    });
    expect(await jsonReply(await postJson(url, get, null))).toMatchObject({
      result: { structuredContent: { messages: [{ content: message }] } },
    });
  });
});

test("stateless POSTs recheck credentials, context, old sessions and request limits", async (): Promise<void> => {
  await withStatelessServer(
    async (url: URL): Promise<void> => {
      const ping: Record<string, unknown> = { id: 1, jsonrpc: "2.0", method: "ping" };
      expect(await jsonReply(await postJson(url, ping, null))).toMatchObject({ id: 1, result: {} });
      const denied: Response = await post(url, "invalid", null, ping);
      expect(denied.status).toBe(401);
      await denied.text();
      const stale: Response = await postJson(url, ping, "old-session");
      expect(stale.status).toBe(404);
      await stale.text();
      const invalid: Headers = requestHeaders();
      invalid.set("x-murmur-client", "not valid!");
      const context: Response = await fetch(url, {
        method: "POST",
        headers: invalid,
        body: JSON.stringify(ping),
      });
      expect(context.status).toBe(400);
      expect(await context.text()).toContain("Invalid Murmur context header");
      const oversized: Response = await postJson(url, { ...ping, id: "x".repeat(1025) }, null);
      expect(oversized.status).toBe(400);
      expect(await oversized.text()).toContain("request ID exceeds");
      const throttled: Response = await postJson(url, ping, null);
      expect(throttled.status).toBe(429);
      expect(throttled.headers.get("retry-after")).toBe("60");
      await throttled.text();
    },
    { MURMUR_RATE_LIMIT_PER_MINUTE: "4" },
  );
});

test("a pending stateless application holds request capacity until its response ends", async (): Promise<void> => {
  const entered: ReturnType<typeof Promise.withResolvers<void>> = Promise.withResolvers<void>();
  const release: ReturnType<typeof Promise.withResolvers<void>> = Promise.withResolvers<void>();
  let created: number = 0;
  await withStatelessServer(
    async (url: URL): Promise<void> => {
      const first: Promise<Response> = postJson(url, initializeRequest(1), null);
      try {
        await entered.promise;
        const overflow: Response = await postJson(url, initializeRequest(1), null);
        expect(overflow.status).toBe(503);
        expect(await overflow.json()).toEqual({ error: "MCP request capacity reached" });
        expect(created).toBe(1);
        release.resolve();
        await jsonReply(await first);
        await jsonReply(await postJson(url, initializeRequest(1), null));
        expect(created).toBe(2);
      } finally {
        release.resolve();
        await first;
      }
    },
    { MURMUR_MAX_ACTIVE_REQUESTS: "1" },
    {
      applicationFactory: async (request: HostedApplicationRequest): Promise<MurmurApplication> => {
        created += 1;
        entered.resolve();
        await release.promise;
        return await createHostedMurmurApplication(request);
      },
    },
  );
});

test("a revocation during application setup prevents a stateless mutation", async (): Promise<void> => {
  let revoke: boolean = true;
  await withStatelessServer(
    async (url: URL): Promise<void> => {
      const register: Record<string, unknown> = toolRequest("register_agent", {
        agent_id: "stale-principal",
        display_name: "Stale principal",
      });
      const rejected: Response = await postJson(url, register, null);
      expect(rejected.status).toBe(409);
      await rejected.text();
      revoke = false;
      const list: Response = await postJson(url, toolRequest("list_agents", {}), null);
      expect(await jsonReply(list)).toMatchObject({
        result: { structuredContent: { agents: [] } },
      });
    },
    {},
    {
      applicationFactory: async (request: HostedApplicationRequest): Promise<MurmurApplication> => {
        if (revoke) await request.onTokenRevoked(request.principal.tokenId);
        return await createHostedMurmurApplication(request);
      },
    },
  );
});

function unexpected(): never {
  throw new Error("Unexpected hosted operation");
}

function approvalControlPlane(
  operator: HostedTokenSecret,
  worker: HostedTokenSecret,
  revoked: string[],
): HostedControlPlane {
  return {
    authenticate: async (token: string): Promise<HostedPrincipal | null> => {
      if (token === operator.secret)
        return {
          kind: "operator",
          keyId: operator.keyId,
          tokenId: "operator",
          credentialHash: operator.hash,
        };
      if (token === worker.secret)
        return {
          kind: "tenant",
          role: "agent",
          tenantId: TenantId.founding(),
          tokenId: "worker",
        };
      return null;
    },
    credentialAdmission: (): null => null,
    close: async (): Promise<void> => {},
    getE2eeEntitlement: async (): Promise<E2eeEntitlementRecord> => ({
      plaintextWritesBlocked: false,
      retainedCiphertextMessages: 0,
      state: "off",
      trustPolicyVersion: null,
      unprovisionedActiveAgents: 0,
      unreadPlaintextMessages: 0,
    }),
    revokeOperatorToken: async (_principal: OperatorPrincipal, keyId: string): Promise<string> => {
      revoked.push(keyId);
      return "revoked-operator";
    },
    adoptLegacyFoundingToken: unexpected,
    askOrchestrator: unexpected,
    bootstrapOperatorToken: unexpected,
    clearOrchestratorPolicy: unexpected,
    createOperatorToken: unexpected,
    createOrchestratorToken: unexpected,
    createTenant: unexpected,
    createToken: unexpected,
    getDelegation: unexpected,
    hasActiveOperator: unexpected,
    listAdminAudit: unexpected,
    listOperatorTokens: unexpected,
    listOrchestratorPolicies: unexpected,
    listTenants: unexpected,
    listTokens: unexpected,
    mintTenantAdminToken: unexpected,
    resetE2eeIdentity: unexpected,
    resolveOrchestrator: unexpected,
    restoreTenant: unexpected,
    revokeToken: unexpected,
    selfServiceRegisterTenant: unexpected,
    setOrchestratorPolicy: unexpected,
    suspendTenant: unexpected,
    tenantOnboardingEnabled: unexpected,
    transitionE2ee: unexpected,
  };
}

test("only privileged form clients opting in can retain a session for approval on the active POST", async (): Promise<void> => {
  const operator: HostedTokenSecret = generateTokenSecret("mur_op");
  const worker: HostedTokenSecret = generateTokenSecret("mur");
  const revoked: string[] = [];
  const authenticator: HostedAuthenticator = new HostedAuthenticator({
    allowBootstrap: false,
    controlPlane: approvalControlPlane(operator, worker, revoked),
    legacyToken: null,
    mode: "multi-tenant",
    tenantOnboardingEnabled: true,
  });
  await withStatelessServer(
    async (url: URL): Promise<void> => {
      const action: string = "revoke_operator_token";
      const args: Record<string, unknown> = { key_id: "example1" };
      const mutation: Record<string, unknown> = toolRequest(action, args);
      await jsonReply(await post(url, operator.secret, null, initializeRequest(1)));
      expect(await jsonReply(await post(url, operator.secret, null, mutation))).toMatchObject({
        result: { isError: true },
      });
      const formClient: Record<string, unknown> = {
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: { elicitation: { form: {} } },
          clientInfo: { name: "test-host", version: "1.0.0" },
          protocolVersion: LATEST_PROTOCOL_VERSION,
        },
      };
      await jsonReply(await post(url, operator.secret, null, formClient));
      const optIn: (token: string, body: unknown) => Promise<Response> = async (
        token: string,
        body: unknown,
      ): Promise<Response> => {
        const headers: Headers = requestHeaders(null, token);
        headers.set("X-Murmur-Approval-Session", "1");
        return await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
      };
      await jsonReply(await optIn(worker.secret, formClient));
      await jsonReply(await optIn(operator.secret, initializeRequest(1)));
      const init: Response = await optIn(operator.secret, formClient);
      const session: string | null = init.headers.get("mcp-session-id");
      await init.text();
      if (session === null) throw new Error("Missing approval session");
      const ready: Response = await post(url, operator.secret, session, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      expect(ready.status).toBe(202);
      const headers: Headers = requestHeaders(session, operator.secret);
      await expectNoStream(url, headers);
      const denied: Response = await post(url, worker.secret, session, mutation);
      expect(denied.status).toBe(404);
      await denied.text();
      const prompt: Response = await post(url, operator.secret, session, mutation);
      expect(prompt.headers.get("content-type")).toContain("text/event-stream");
      let prompted: boolean = false;
      const response: unknown = await readApprovedHostedResponse(
        prompt,
        action,
        args,
        async (id: string | number, result: ElicitResult): Promise<Response> => {
          expect(revoked).toEqual([]);
          prompted = true;
          return await post(url, operator.secret, session, { id, jsonrpc: "2.0", result });
        },
      );
      expect(prompted).toBe(true);
      expect(response).toMatchObject({ result: { structuredContent: { revoked: true } } });
      expect(revoked).toEqual(["example1"]);
      const closed: Response = await fetch(url, { headers, method: "DELETE" });
      expect(closed.status).toBe(200);
      await closed.text();
    },
    { MURMUR_MAX_SESSIONS: "1" },
    { authenticator },
  );
});
