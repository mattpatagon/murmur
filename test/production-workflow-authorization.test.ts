import { expect, test } from "bun:test";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import process from "node:process";

function property(value: unknown, name: string): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a workflow mapping");
  }
  return Reflect.get(value, name);
}

test("every production job rejects manually dispatched branches and tags before authorization", (): void => {
  const directory: URL = new URL("../.github/workflows/", import.meta.url);
  let protectedJobs: number = 0;
  for (const filename of readdirSync(directory)) {
    if (!filename.endsWith(".yml") && !filename.endsWith(".yaml")) continue;
    const workflow: unknown = Bun.YAML.parse(readFileSync(new URL(filename, directory), "utf8"));
    const jobs: unknown = property(workflow, "jobs");
    if (jobs === null || typeof jobs !== "object" || Array.isArray(jobs)) {
      throw new Error("Expected workflow jobs");
    }
    for (const jobName of Object.keys(jobs)) {
      const job: unknown = property(jobs, jobName);
      const environment: unknown = property(job, "environment");
      if (environment === undefined) continue;
      const environmentName: unknown =
        typeof environment === "string" ? environment : property(environment, "name");
      if (environmentName !== "production") continue;
      expect(property(job, "if")).toBe(`\${{ github.ref == 'refs/heads/main' }}`);
      protectedJobs += 1;
    }
  }
  expect(protectedJobs).toBeGreaterThanOrEqual(2);
});

test("every production deploy uses request-based CPU and scales to zero", (): void => {
  const workflow: unknown = Bun.YAML.parse(
    readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8"),
  );
  const steps: unknown = property(property(property(workflow, "jobs"), "deploy"), "steps");
  if (!Array.isArray(steps)) throw new Error("Expected deployment steps");
  let deployments: number = 0;
  for (const step of steps) {
    const script: unknown = property(step, "run");
    if (typeof script !== "string" || !script.includes("gcloud run deploy")) continue;
    expect(script).toMatch(/--cpu-throttling\s/u);
    expect(script).toMatch(/--min\s+0\s/u);
    expect(script).toMatch(/--min-instances\s+0\s/u);
    expect(script).toMatch(/--max\s+1\s/u);
    expect(script).toMatch(/--max-instances\s+1\s/u);
    expect(script).toMatch(/--cpu\s+1\s/u);
    expect(script).toMatch(/--memory\s+512Mi\s/u);
    deployments += 1;
  }
  expect(deployments).toBe(2);
});

test.skipIf(process.platform === "win32")(
  "the production SHA identifies the Cloud Run image even when Docker builds an attested index",
  (): void => {
    const workflow: unknown = Bun.YAML.parse(
      readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8"),
    );
    const steps: unknown = property(property(property(workflow, "jobs"), "deploy"), "steps");
    if (!Array.isArray(steps)) throw new Error("Expected deployment steps");
    const push: unknown = steps.find(
      (step: unknown): boolean => property(step, "name") === "Push production image",
    );
    const script: unknown = property(push, "run");
    if (typeof script !== "string") throw new Error("Expected image publication script");
    // Model Docker's default index push and explicit platform selection without registry access.
    const registry: string = `
    PATH=/no-external-commands
    gcloud() { :; }
    docker() {
      case "$1" in
        tag) [[ "$2" == "$IMAGE" ]] && alias_image="$3" ;;
        push)
          if [[ "$2" == "--platform" && "$3" == "linux/amd64" ]]; then
            printf '%s runtime\\n' "$4"
          elif [[ "$2" == "$IMAGE" || "$2" == "$alias_image" ]]; then
            printf '%s index\\n' "$2"
          else
            return 1
          fi ;;
        *) return 1 ;;
      esac
    }
  `;
    const sha: string = "a".repeat(40);
    const result: SpawnSyncReturns<string> = spawnSync("bash", ["-c", registry + script], {
      encoding: "utf8",
      env: { GITHUB_SHA: sha, IMAGE: `registry/service:${sha}`, REGION: "test" },
      timeout: 5_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      `registry/service:index-${sha} index`,
      `registry/service:${sha} runtime`,
    ]);
  },
);
