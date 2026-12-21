import { expect, test } from "bun:test";

import {
  type DeploySecretPermissionOptions,
  verifyDeploySecretPermissions,
} from "../scripts/verify-deploy-secret-permissions.js";

function secretName(input: string | URL | Request): string {
  const url: URL = new URL(String(input));
  const match: RegExpMatchArray | null =
    url.origin === "https://secretmanager.googleapis.com"
      ? url.pathname.match(
          /^\/v1\/projects\/test-project\/secrets\/([^:]+)(?::testIamPermissions)?$/,
        )
      : null;
  if (match === null || match[1] === undefined) {
    throw new Error(`Unexpected permission probe URL: ${url.href}`);
  }
  return decodeURIComponent(match[1]);
}

function assertGoogleRequest(input: string | URL | Request, init: RequestInit | undefined): void {
  secretName(input);
  if (init === undefined) {
    throw new Error("Google request options are required");
  }
  const headers: Headers = new Headers(init.headers);
  const permissionProbe: boolean = isPermissionProbe(input);
  if (
    headers.get("Authorization") !== "Bearer test-access-token" ||
    (permissionProbe &&
      (init.method !== "POST" || headers.get("Content-Type") !== "application/json")) ||
    (!permissionProbe && (init.method !== "GET" || init.body !== undefined))
  ) {
    throw new Error("Request does not match the Google Secret Manager REST contract");
  }
}

function permissionRequest(init: RequestInit | undefined): string[] {
  if (init === undefined || typeof init.body !== "string") {
    throw new Error("Permission probe must have a JSON string body");
  }
  const parsed: unknown = JSON.parse(init.body);
  const permissions: unknown =
    parsed !== null && typeof parsed === "object" ? Reflect.get(parsed, "permissions") : undefined;
  if (
    !Array.isArray(permissions) ||
    !permissions.every((value: unknown): boolean => typeof value === "string")
  ) {
    throw new Error("Permission probe body must contain string permissions");
  }
  return permissions;
}

function isPermissionProbe(input: string | URL | Request): boolean {
  return new URL(String(input)).pathname.endsWith(":testIamPermissions");
}

function options(
  fetcher: NonNullable<DeploySecretPermissionOptions["fetcher"]>,
  legacySecretValueRequired: boolean = true,
): DeploySecretPermissionOptions {
  return {
    accessToken: "test-access-token",
    fetcher,
    legacySecretValueRequired,
    projectId: "test-project",
  };
}

interface GoogleFetcherOptions {
  metadataStatus?: (secretName: string) => number;
  permissions?: (secretName: string, requestedPermissions: string[]) => string[];
}

function googleFetcher(
  fakeOptions: GoogleFetcherOptions = {},
): NonNullable<DeploySecretPermissionOptions["fetcher"]> {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    assertGoogleRequest(input, init);
    const requestedSecret: string = secretName(input);
    if (!isPermissionProbe(input)) {
      const status: number =
        fakeOptions.metadataStatus === undefined
          ? 200
          : fakeOptions.metadataStatus(requestedSecret);
      return status === 200
        ? Response.json({ name: `projects/test-project/secrets/${requestedSecret}` })
        : new Response(null, { status });
    }
    const requestedPermissions: string[] = permissionRequest(init);
    const permissions: string[] =
      fakeOptions.permissions === undefined
        ? requestedPermissions
        : fakeOptions.permissions(requestedSecret, requestedPermissions);
    return Response.json({ permissions });
  };
}

async function expectMetadataError(secret: string, status: number, error: string): Promise<void> {
  const fetcher: NonNullable<DeploySecretPermissionOptions["fetcher"]> = googleFetcher({
    metadataStatus: (candidate: string): number => (candidate === secret ? status : 200),
  });
  await expect(verifyDeploySecretPermissions(options(fetcher))).rejects.toThrow(error);
}

test("deploy preflight requires every permission before migrations", async (): Promise<void> => {
  const requestedSecrets: string[] = [];
  const fetcher: NonNullable<DeploySecretPermissionOptions["fetcher"]> = googleFetcher({
    permissions: (secret: string, requested: string[]): string[] => {
      requestedSecrets.push(secret);
      return requested;
    },
  });

  await expect(verifyDeploySecretPermissions(options(fetcher))).resolves.toEqual({
    legacySecretExists: true,
  });
  expect(requestedSecrets).toEqual([
    "MURMUR_CI_DATABASE_URL",
    "MURMUR_DATABASE_CA",
    "MURMUR_DATABASE_URL",
    "MURMUR_OPERATOR_TOKEN",
    "MURMUR_API_TOKEN",
  ]);
});

test("deploy preflight reports the exact missing secret permission", async (): Promise<void> => {
  const fetcher: NonNullable<DeploySecretPermissionOptions["fetcher"]> = googleFetcher({
    permissions: (secret: string, requested: string[]): string[] =>
      secret === "MURMUR_DATABASE_URL"
        ? requested.filter(
            (permission: string): boolean => permission !== "secretmanager.versions.list",
          )
        : requested,
  });

  await expect(verifyDeploySecretPermissions(options(fetcher))).rejects.toThrow(
    "Missing Secret Manager permissions for MURMUR_DATABASE_URL: secretmanager.versions.list",
  );
});

test("deploy preflight requires the operator secret to be pre-created", async (): Promise<void> =>
  expectMetadataError(
    "MURMUR_OPERATOR_TOKEN",
    404,
    "MURMUR_OPERATOR_TOKEN must exist before the deployment starts",
  ));

test("deploy preflight requires the legacy secret until adoption", async (): Promise<void> =>
  expectMetadataError(
    "MURMUR_API_TOKEN",
    404,
    "MURMUR_API_TOKEN must exist until legacy adoption is complete",
  ));

test("strict redeploy permits a deleted legacy secret", async (): Promise<void> => {
  const requestedSecrets: string[] = [];
  const fetcher: NonNullable<DeploySecretPermissionOptions["fetcher"]> = googleFetcher({
    metadataStatus: (secret: string): number => (secret === "MURMUR_API_TOKEN" ? 404 : 200),
    permissions: (secret: string, requested: string[]): string[] => {
      requestedSecrets.push(secret);
      return requested;
    },
  });
  await expect(verifyDeploySecretPermissions(options(fetcher, false))).resolves.toEqual({
    legacySecretExists: false,
  });
  expect(requestedSecrets).not.toContain("MURMUR_API_TOKEN");
});

test("strict redeploy requires revocation permissions while the legacy secret exists", async (): Promise<void> => {
  const fetcher: NonNullable<DeploySecretPermissionOptions["fetcher"]> = googleFetcher({
    permissions: (secret: string, requested: string[]): string[] =>
      secret === "MURMUR_API_TOKEN"
        ? requested.filter(
            (permission: string): boolean => permission !== "secretmanager.secrets.setIamPolicy",
          )
        : requested,
  });
  await expect(verifyDeploySecretPermissions(options(fetcher, false))).rejects.toThrow(
    "Missing Secret Manager permissions for MURMUR_API_TOKEN: secretmanager.secrets.setIamPolicy",
  );
});

test("deploy preflight fails closed on a denied secret metadata read", async (): Promise<void> =>
  expectMetadataError(
    "MURMUR_OPERATOR_TOKEN",
    403,
    "Secret Manager could not read MURMUR_OPERATOR_TOKEN (HTTP 403)",
  ));

test("workflow performs authoritative secret reads before applying migrations", async (): Promise<void> => {
  const workflow: string = await Bun.file(".github/workflows/deploy.yml").text();
  const preflight: string = await Bun.file("scripts/deploy/validate-secret-permissions.sh").text();
  const preflightPosition: number = workflow.indexOf("Validate Secret Manager rollout permissions");
  const applyPosition: number = workflow.indexOf(
    "Apply migrations and verify shared Postgres",
    preflightPosition,
  );
  expect(preflightPosition).toBeGreaterThan(-1);
  expect(applyPosition).toBeGreaterThan(preflightPosition);
  expect(workflow).toContain("bash scripts/deploy/validate-secret-permissions.sh");
  const orderedMarkers: string[] = [
    "gcloud secrets versions list MURMUR_DATABASE_URL",
    "gcloud secrets get-iam-policy MURMUR_API_TOKEN",
    "--secret MURMUR_API_TOKEN",
    "--secret MURMUR_OPERATOR_TOKEN",
  ];
  let previousPosition: number = -1;
  for (const marker of orderedMarkers) {
    const position: number = preflight.indexOf(marker, previousPosition + 1);
    expect(position).toBeGreaterThan(previousPosition);
    previousPosition = position;
  }
});

test("workflow freezes policy writers across migration and replica cutover", async (): Promise<void> => {
  const workflow: string = await Bun.file(".github/workflows/deploy.yml").text();
  const privilegeScript: string = await Bun.file(
    "scripts/deploy/set-orchestrator-policy-mutations.sh",
  ).text();
  const freezePosition: number = workflow.indexOf("Freeze orchestrator policy mutations");
  const migrationPosition: number = workflow.indexOf(
    "Apply migrations and verify shared Postgres",
    freezePosition,
  );
  const deployPosition: number = workflow.indexOf("Deploy Cloud Run revision", migrationPosition);
  const healthPosition: number = workflow.indexOf(
    "Verify production tenant contract and final health",
    deployPosition,
  );
  const unfreezePosition: number = workflow.indexOf(
    "Unfreeze orchestrator policy mutations",
    healthPosition,
  );
  expect(freezePosition).toBeGreaterThan(-1);
  expect(migrationPosition).toBeGreaterThan(freezePosition);
  expect(deployPosition).toBeGreaterThan(migrationPosition);
  expect(healthPosition).toBeGreaterThan(deployPosition);
  expect(unfreezePosition).toBeGreaterThan(healthPosition);
  expect(privilegeScript).toContain("revoke insert, update");
  expect(privilegeScript).toContain("grant select, insert, update");
  expect(privilegeScript).toContain("has_table_privilege");
  expect(privilegeScript).toContain("lock_timeout = '5s'");
  expect(privilegeScript).toContain("statement_timeout = '30s'");
  expect(privilegeScript).toContain("export PGPASSWORD=");
  expect(privilegeScript).not.toContain('psql "$database_url"');
  expect(privilegeScript).not.toContain('echo "::add-mask::$database_url"');
});

test("workflow resumes runtime credentials through the reachable admin database", async (): Promise<void> => {
  const workflow: string = await Bun.file(".github/workflows/deploy.yml").text();
  const migrations: string = await Bun.file("scripts/deploy/apply-migrations.sh").text();
  expect(migrations).not.toContain('psql "$candidate_url"');
  expect(migrations).toContain("MURMUR_RUNTIME_DATABASE_URL_TO_INSPECT");
  expect(workflow).toContain("bash scripts/deploy/apply-migrations.sh");
  const migrationPosition: number = workflow.indexOf("Apply migrations and verify shared Postgres");
  const buildPosition: number = workflow.indexOf("Build production image", migrationPosition);
  const pushPosition: number = workflow.indexOf("Push production image", buildPosition);
  const compatibilityPosition: number = workflow.indexOf(
    "Deploy compatibility revision before runtime credential rotation",
    pushPosition,
  );
  const recoverPosition: number = workflow.indexOf(
    "Recover staged runtime database credential",
    compatibilityPosition,
  );
  const applyPosition: number = workflow.indexOf(
    "MURMUR_RUNTIME_DATABASE_CREDENTIAL_URL",
    recoverPosition,
  );
  const deployPosition: number = workflow.indexOf("Deploy Cloud Run revision", applyPosition);
  expect(migrationPosition).toBeGreaterThan(-1);
  expect(buildPosition).toBeGreaterThan(migrationPosition);
  expect(pushPosition).toBeGreaterThan(buildPosition);
  expect(compatibilityPosition).toBeGreaterThan(pushPosition);
  expect(recoverPosition).toBeGreaterThan(compatibilityPosition);
  expect(applyPosition).toBeGreaterThan(recoverPosition);
  expect(deployPosition).toBeGreaterThan(applyPosition);
});

test("workflow preserves revisions without bypassing writer drainage for contraction", async (): Promise<void> => {
  const workflow: string = await Bun.file(".github/workflows/deploy.yml").text();
  const preflightPosition: number = workflow.indexOf("Verify preserved revision compatibility");
  const migrationPosition: number = workflow.indexOf("Apply migrations and verify shared Postgres");
  expect(preflightPosition).toBeGreaterThan(-1);
  expect(migrationPosition).toBeGreaterThan(preflightPosition);
  expect(workflow).toContain("fetch-depth: 0");
  expect(workflow).toContain("bash scripts/deploy/verify-preserved-revisions.sh");
  const drainPosition: number = workflow.indexOf("Preserve superseded Cloud Run revisions");
  const finalizePosition: number = workflow.indexOf(
    "Finalize tenant-qualified database keys",
    drainPosition,
  );
  expect(drainPosition).toBeGreaterThan(-1);
  expect(finalizePosition).toBeGreaterThan(drainPosition);
  expect(workflow.slice(drainPosition, finalizePosition)).toContain(
    "bash scripts/deploy/preserve-revisions.sh",
  );
  const drainStep: string = await Bun.file("scripts/deploy/preserve-revisions.sh").text();
  expect(drainStep).toContain("gcloud run services update-traffic");
  expect(workflow).not.toContain("gcloud run revisions delete");
  expect(drainStep).not.toContain("gcloud run revisions delete");
  expect(drainStep).toContain("--to-latest");
  expect(drainStep).not.toContain('--to-revisions "$latest_revision=100"');
  expect(drainStep).toContain("--clear-tags");
  expect(drainStep).toContain("if [ \"$TENANT_CONTRACT_FINALIZE_REQUIRED\" = 'true' ]");
  expect(drainStep).toContain("--limit 2");
  expect(drainStep).not.toContain('--filter "metadata.name!=');
  expect(drainStep).toContain('if [ "$revision_inventory" != "$latest_revision"');
  expect(drainStep).toContain("independently verified writer drainage");
  expect(drainStep).toContain("exit 1");
  expect(drainStep).not.toContain("ADOPTION_REQUIRED");
});

test("automatic migrations preserve retained messages and broadcasts", async (): Promise<void> => {
  const migrations: string = await Bun.file("scripts/deploy/apply-migrations.sh").text();
  expect(migrations).not.toContain("prune-expired-before-migration");
  expect(migrations).toContain(
    'bunx supabase db push --db-url "$database_url" --include-all --yes',
  );
});

test("every production revision publishes its exact source revision", async (): Promise<void> => {
  const workflow: string = await Bun.file(".github/workflows/deploy.yml").text();
  const environmentUpdates: readonly string[] = workflow
    .split("\n")
    .filter((line: string): boolean => line.includes("--update-env-vars"));
  expect(environmentUpdates).toHaveLength(4);
  environmentUpdates.forEach((line: string): void => {
    expect(line).toContain('MURMUR_RELEASE_REVISION="$GITHUB_SHA"');
    expect(line).toContain("MURMUR_STATELESS_HTTP=1");
    expect(line).toContain("MURMUR_MAX_STREAM_LIFETIME_MS=3300000");
    expect(line).toContain("MURMUR_PUBLIC_ORIGIN=https://api.usemurmur.dev");
  });
});

test("production smoke masks privileged credentials before live isolation checks", async (): Promise<void> => {
  const workflow: string = await Bun.file(".github/workflows/production-smoke.yml").text();
  expect(workflow).toContain("workflow_dispatch:");
  expect(workflow).not.toContain("pull_request:");
  expect(workflow).not.toContain("push:");
  const operatorReadPosition: number = workflow.indexOf("--secret MURMUR_OPERATOR_TOKEN");
  const operatorMaskPosition: number = workflow.indexOf('echo "::add-mask::$operator_token"');
  const verificationPosition: number = workflow.indexOf("bun scripts/verify-production-hosted.ts");
  expect(operatorReadPosition).toBeGreaterThan(-1);
  expect(operatorMaskPosition).toBeGreaterThan(operatorReadPosition);
  expect(verificationPosition).toBeGreaterThan(operatorMaskPosition);
  expect(workflow).not.toContain("MURMUR_API_TOKEN");
  expect(workflow).not.toContain("MURMUR_LIVE_FOUNDING_TOKEN");
});

test("production E2E smoke proves direct, broadcast, and orchestrator ciphertext paths", async (): Promise<void> => {
  const canary: string = await Bun.file("scripts/lib/production-e2ee-canary.ts").text();
  const broadcast: string = await Bun.file(
    "scripts/lib/production-e2ee-broadcast-canary.ts",
  ).text();
  const orchestration: string = await Bun.file(
    "scripts/lib/production-e2ee-orchestration-canary.ts",
  ).text();
  const verifier: string = await Bun.file("scripts/lib/production-e2ee-canary-support.ts").text();
  expect(canary).toContain("executeProductionEncryptedBroadcast");
  expect(canary).toContain("executeProductionEncryptedOrchestration");
  expect(canary).toContain("encrypted_broadcast_fanout: true");
  expect(canary).toContain("encrypted_orchestrator_round_trip: true");
  expect(broadcast).toContain('"prepare_encrypted_broadcast"');
  expect(broadcast).toContain('"put_encrypted_broadcast_delivery"');
  expect(broadcast).toContain('"commit_encrypted_broadcast"');
  expect(broadcast).toContain("A partial encrypted broadcast became visible before commit");
  expect(orchestration).toContain('"claim_orchestrator_prekey"');
  expect(orchestration).toContain("Orchestrator question plaintext reached the server");
  expect(orchestration).toContain("Orchestrator reply plaintext reached the server");
  expect(orchestration).toContain('!senderTools.includes("ask_orchestrator")');
  expect(verifier).toContain('new URL("../verify-e2ee-capture.ts", import.meta.url)');
});

test("workflows pin every GitHub Action to an immutable commit", async (): Promise<void> => {
  const workflowPaths: readonly string[] = [
    ".github/workflows/ci.yml",
    ".github/workflows/deploy.yml",
    ".github/workflows/production-smoke.yml",
  ];
  for (const workflowPath of workflowPaths) {
    const workflow: string = await Bun.file(workflowPath).text();
    const actionUses: readonly string[] = workflow
      .split("\n")
      .filter((line: string): boolean => /^\s*uses:/u.test(line));
    expect(actionUses.length).toBeGreaterThan(0);
    actionUses.forEach((line: string): void => {
      expect(line).toMatch(/^\s*uses:\s+[^\s@]+@[0-9a-f]{40}(?:\s+#\s+v\d+)?\s*$/u);
    });
  }
});
