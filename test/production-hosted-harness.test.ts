import { expect, test } from "bun:test";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "bun";
import { z } from "zod";

import {
  closeProductionHarnesses,
  connectProductionHarness,
  type ProductionHarness,
  productionToolNames,
  verifyNoIdleStream,
} from "../scripts/lib/production-hosted-harness.js";

const SESSION: string = "production-harness-fixture";
const TOKEN: string = "production-harness-synthetic-credential";
const REQUEST_SCHEMA: z.ZodType<{ readonly method: string }> = z.object({
  method: z.string(),
});

type HarnessFixture = {
  readonly endpoint: URL;
  readonly requests: Request[];
  readonly methods: string[];
};

async function withFixture(
  replies: readonly Response[],
  operation: (fixture: HarnessFixture) => Promise<void>,
  getStatus: number = 405,
): Promise<void> {
  const requests: Request[] = [];
  const methods: string[] = [];
  let initializations: number = 0;
  const server: Server<undefined> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request: Request): Promise<Response> => {
      requests.push(new Request(request.url, { method: request.method, headers: request.headers }));
      if (request.method !== "POST") {
        methods.push(request.method);
        return new Response(null, { status: getStatus });
      }
      const payload: { readonly method: string } = REQUEST_SCHEMA.parse(await request.json());
      methods.push(payload.method);
      if (payload.method === "initialize") {
        const configured: Response | undefined = replies[initializations];
        initializations += 1;
        if (configured !== undefined) return configured;
        return Response.json(
          { id: 1, jsonrpc: "2.0", result: {} },
          { headers: { "mcp-session-id": SESSION } },
        );
      }
      if (payload.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (payload.method === "tools/list") {
        return Response.json({ id: 2, jsonrpc: "2.0", result: { tools: [] } });
      }
      return Response.json({ error: "Unexpected fixture method" }, { status: 400 });
    },
  });
  try {
    await operation({ endpoint: new URL("/mcp", server.url), requests, methods });
  } finally {
    await server.stop(true);
  }
}

test("agent smoke checks JSON POSTs and GET rejection without session cleanup", async (): Promise<void> => {
  await withFixture(
    [Response.json({ id: 1, jsonrpc: "2.0", result: {} })],
    async (fixture: HarnessFixture): Promise<void> => {
      const agent: ProductionHarness = await connectProductionHarness(
        fixture.endpoint,
        TOKEN,
        "agent-fixture",
        "stateless",
      );
      expect(agent.sessionId).toBeNull();
      expect(
        fixture.requests.map((r: Request): string | null =>
          r.headers.get("x-murmur-approval-session"),
        ),
      ).toEqual([null, null]);
      await verifyNoIdleStream(agent);
      expect(await productionToolNames(agent)).toEqual([]);
      await closeProductionHarnesses([agent]);
      expect(fixture.methods).toEqual([
        "initialize",
        "notifications/initialized",
        "GET",
        "tools/list",
      ]);
      for (const request of fixture.requests.slice(1)) {
        expect(request.headers.get("mcp-session-id")).toBeNull();
        expect(request.headers.get("mcp-protocol-version")).toBe(LATEST_PROTOCOL_VERSION);
        expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
        if (request.method === "GET")
          expect(request.headers.get("accept")).toBe("text/event-stream");
      }
    },
  );
});

test("agent smoke rejects a session ID or event stream", async (): Promise<void> => {
  for (const replies of [
    [],
    [
      new Response('data: {"id":1,"jsonrpc":"2.0","result":{}}\n\n', {
        headers: { "content-type": "text/event-stream" },
      }),
    ],
  ]) {
    await withFixture(replies, async (fixture: HarnessFixture): Promise<void> => {
      await expect(
        connectProductionHarness(fixture.endpoint, TOKEN, "agent-fixture", "stateless"),
      ).rejects.toThrow("Expected a stateless MCP response");
      expect(fixture.methods).toEqual(["initialize"]);
    });
  }
});

test("approval sessions also reject a successful idle GET", async (): Promise<void> => {
  await withFixture(
    [],
    async (fixture: HarnessFixture): Promise<void> => {
      const harness: ProductionHarness = await connectProductionHarness(
        fixture.endpoint,
        TOKEN,
        "approval-fixture",
      );
      expect(
        fixture.requests.map((r: Request): string | null =>
          r.headers.get("x-murmur-approval-session"),
        ),
      ).toEqual(["1", null]);
      await expect(verifyNoIdleStream(harness)).rejects.toThrow("Expected HTTP 405");
      const streamRequest: Request | undefined = fixture.requests.at(-1);
      if (streamRequest === undefined) throw new Error("Missing GET");
      expect(streamRequest.headers.get("mcp-session-id")).toBe(SESSION);
    },
    200,
  );
});

function authenticationCapacity(status: number): Response {
  return Response.json(
    { error: "Authentication capacity reached" },
    { headers: { "retry-after": "1", "cache-control": "no-store" }, status },
  );
}

test.each([429, 503])(
  "production harness retries authentication HTTP %i and initializes the resulting session",
  async (status: number): Promise<void> => {
    await withFixture(
      [authenticationCapacity(status)],
      async (fixture: HarnessFixture): Promise<void> => {
        const harness: ProductionHarness = await connectProductionHarness(
          fixture.endpoint,
          TOKEN,
          "capacity-recovery-fixture",
        );
        expect(harness.sessionId).toBe(SESSION);
        expect(harness.url.href).toBe(fixture.endpoint.href);
        expect(fixture.methods).toEqual(["initialize", "initialize", "notifications/initialized"]);
        const initialized: Request | undefined = fixture.requests.at(-1);
        if (initialized === undefined) throw new Error("Initialized notification was not observed");
        expect(initialized.headers.get("mcp-session-id")).toBe(SESSION);
        expect(initialized.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      },
    );
  },
);

test("production harness does not retry a non-authentication HTTP 429", async (): Promise<void> => {
  await withFixture(
    [Response.json({ error: "MCP request rate limit reached" }, { status: 429 })],
    async (fixture: HarnessFixture): Promise<void> => {
      await expect(
        connectProductionHarness(fixture.endpoint, TOKEN, "unrelated-throttling-fixture"),
      ).rejects.toThrow("Murmur returned HTTP 429");
      expect(fixture.methods).toEqual(["initialize"]);
    },
  );
});

test("production harness exhausts exactly six authentication HTTP 429 attempts", async (): Promise<void> => {
  const replies: Response[] = Array.from(
    { length: 6 },
    (): Response => authenticationCapacity(429),
  );
  await withFixture(replies, async (fixture: HarnessFixture): Promise<void> => {
    await expect(
      connectProductionHarness(fixture.endpoint, TOKEN, "authentication-exhaustion-fixture"),
    ).rejects.toThrow();
    expect(fixture.methods).toEqual(Array.from({ length: 6 }, (): string => "initialize"));
    expect(fixture.requests).toHaveLength(6);
  });
}, 10_000);
