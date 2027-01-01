import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import packageJson from "../../package.json";
import { afterEach, expect, it, vi } from "vitest";
import { cfAccount, cfClient } from "../../src/cli/cf.js";
import { deploy } from "../../src/cli/deploy.js";
import { createCfRunner, type CommandRunner } from "../../src/cli/runner.js";

const account = "0123456789abcdef0123456789abcdef";
const uuid = "00000000-0000-4000-8000-000000000000";
const directories: string[] = [];
async function project(hostname?: string) {
  const cwd = await mkdtemp(join(tmpdir(), "pkgflare-cf-"));
  directories.push(cwd);
  await writeFile(
    join(cwd, "pkgflare.config.ts"),
    "export default " +
      JSON.stringify({
        name: "acme-registry",
        accountId: account,
        hostname,
        scopes: ["@acme"],
        auth: { provider: "secrets", tokens: [{ binding: "READ_TOKEN", permissions: ["read"] }] },
      }),
  );
  return cwd;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function ok(value: unknown, info?: unknown) {
  return {
    exitCode: 0,
    stdout: JSON.stringify(value),
    stderr: info ? "result_info: " + JSON.stringify(info) : "",
  };
}
const absent = {
  exitCode: 1,
  stdout: "",
  stderr: JSON.stringify({ error: { kind: "api", status: 404, errors: [{ code: 10007 }] } }),
};

it("runs pinned cf discovery, provisioning and a prebuilt dry run against local fixtures", async () => {
  const cwd = await project();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    requests.push(req.method + " " + path);
    res.setHeader("Content-Type", "application/json");
    if (path.endsWith("/versions")) {
      res.statusCode = 404;
      res.end(
        JSON.stringify({
          success: false,
          errors: [{ code: 10007, message: "Worker not found" }],
          result: null,
          messages: [],
        }),
      );
      return;
    }
    if (path.endsWith("/query")) {
      res.end(
        JSON.stringify({
          success: true,
          errors: [],
          messages: [],
          result: [{ success: true, results: [], meta: {} }],
        }),
      );
      return;
    }
    const d1 = path.includes("/d1/");
    const result =
      req.method === "POST"
        ? d1
          ? { name: "acme-registry-metadata", uuid }
          : { name: "acme-registry-packages" }
        : d1
          ? []
          : { buckets: [] };
    res.end(JSON.stringify({ success: true, errors: [], messages: [], result }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing port");
    const url = "http://127.0.0.1:" + address.port;
    vi.stubEnv("CLOUDFLARE_API_BASE_URL", url);
    vi.stubEnv("CF_API_BASE_URL", url);
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "test-token");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", undefined);
    const local = join(cwd, "node_modules", "cf");
    await mkdir(local, { recursive: true });
    await writeFile(
      join(local, "package.json"),
      JSON.stringify({ name: "cf", version: "0.0.1", bin: { cf: "./wrong.js" } }),
    );
    await writeFile(join(local, "wrong.js"), "process.exit(42)");
    const cf = createCfRunner(cwd);
    expect((await cf(["--version"], { silent: true })).stdout.trim()).toBe(
      packageJson.dependencies.cf,
    );
    const runner: CommandRunner = async (args, options) => {
      expect(options?.env?.CLOUDFLARE_ACCOUNT_ID).toBe(account);
      if (args[1] === "migrations") {
        expect(args).toEqual([
          "d1",
          "migrations",
          "apply",
          uuid,
          "--dir",
          join(cwd, ".pkgflare", "migrations"),
        ]);
        return cf(args, options);
      }
      if (args[0] === "deploy") {
        expect(args).toEqual(["deploy", "--prebuilt", "--no-provision"]);
        const result = await cf([...args, "--dry-run"], options);
        expect(result.stderr).toContain("PKGFLARE_DB");
        expect(result.stderr).toContain("PKGFLARE_BUCKET");
        expect(result.stderr).toContain("PKGFLARE_CONFIG");
        return result;
      }
      return cf(args, options);
    };
    await deploy({ cwd, cli: "cf", runner, assetsDirectory: resolve("dist") });
    const paths = requests.map((line) => line.replace("/accounts/" + account, ""));
    const query = "POST /d1/database/" + uuid + "/query";
    expect(paths.slice(5, -1).length).toBeGreaterThanOrEqual(3);
    expect(paths.slice(5, -1).every((path) => path === query)).toBe(true);
    expect(paths.filter((path) => path !== query)).toEqual([
      "GET /workers/workers/acme-registry/versions",
      "GET /d1/database?name=acme-registry-metadata&page=1",
      "GET /r2/buckets?name_contains=acme-registry-packages",
      "POST /d1/database",
      "POST /r2/buckets",
      "GET /workers/workers/acme-registry/versions",
    ]);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}, 30000);

it("follows both pagination formats before matching exact resource names", async () => {
  const run = vi
    .fn<CommandRunner>()
    .mockResolvedValueOnce(
      ok([{ name: "db-other", uuid }], { page: 1, total_count: 2, per_page: 1 }),
    )
    .mockResolvedValueOnce(ok([{ name: "db", uuid }], { page: 2, total_pages: 2 }))
    .mockResolvedValueOnce(ok({ buckets: [{ name: "bucket-other" }] }, { cursor: "next" }))
    .mockResolvedValueOnce(ok({ buckets: [{ name: "bucket" }] }));
  const client = cfClient(run, ".", "state.json", account);
  expect(await client.findD1("db")).toBe(uuid);
  expect(run.mock.calls[1]?.[0]).toContain("2");
  expect(await client.findR2("bucket")).toBe(true);
  expect(run.mock.calls[3]?.[0]).toContain("next");
});

it("accepts only a single valid account from cf auth whoami", async () => {
  const run = vi
    .fn<CommandRunner>()
    .mockResolvedValueOnce(ok({ authenticated: true, accounts: [{ id: account }] }))
    .mockResolvedValueOnce(ok({ authenticated: true, accounts: [] }));
  expect(await cfAccount(run)).toBe(account);
  await expect(cfAccount(run)).rejects.toThrow("single account");
});

it("stops on ambiguous Worker errors and malformed resource data", async () => {
  const run = vi
    .fn<CommandRunner>()
    .mockResolvedValueOnce({ ...absent, stderr: "not found" })
    .mockResolvedValueOnce(ok([{ name: "db" }]))
    .mockResolvedValueOnce(ok({}));
  const client = cfClient(run, ".", "state.json", account);
  await expect(client.workerExists("worker")).rejects.toThrow("verify");
  await expect(client.findD1("db")).rejects.toThrow("identifier");
  await expect(client.findR2("bucket")).rejects.toThrow("R2");
});

it("shares ownership and bindings with Wrangler and cleans up failed Build Output", async () => {
  const cwd = await project("packages.example.com");
  const assetsDirectory = resolve("dist");
  const name = "acme-registry";
  const run = vi
    .fn<CommandRunner>()
    .mockResolvedValueOnce(absent)
    .mockResolvedValueOnce(ok([{ name: name + "-metadata", uuid }]))
    .mockResolvedValueOnce(ok({ buckets: [{ name: name + "-packages" }] }))
    .mockResolvedValueOnce(ok([]))
    .mockResolvedValueOnce(absent)
    .mockResolvedValueOnce(ok(null));
  const first = await deploy({ cwd, assetsDirectory, cli: "cf", runner: run, adoptExisting: true });
  expect(first.registryUrl).toBe("https://packages.example.com");
  const before = await readFile(first.stateFile, "utf8");
  const wrangler = vi.fn<CommandRunner>().mockResolvedValue(ok(null));
  await deploy({ cwd, assetsDirectory, runner: wrangler });
  expect(wrangler.mock.calls.map(([args]) => args[0])).toEqual(["d1", "deploy"]);
  await writeFile(join(cwd, "tokens.env"), "READ_TOKEN=fixture");
  let build = "";
  const retry: CommandRunner = async (args, options) => {
    if (args[0] === "deploy") {
      expect(args.slice(-2)).toEqual(["--secrets-file", join(cwd, "tokens.env")]);
      build = options?.cwd ?? "";
      const worker = await readFile(
        join(build, ".cloudflare/output/v1/workers/default/worker.config.json"),
        "utf8",
      );
      expect(worker).not.toContain("fixture");
      expect(JSON.parse(worker)).toMatchObject({
        domains: ["packages.example.com"],
        workersDev: false,
        env: { PKGFLARE_DB: { id: uuid } },
      });
      throw new Error("interrupted");
    }
    expect(args[1]).toBe("migrations");
    return ok([]);
  };
  await expect(
    deploy({ cwd, assetsDirectory, runner: retry, cli: "cf", secretsFile: "tokens.env" }),
  ).rejects.toThrow("interrupted");
  expect(build.startsWith(join(cwd, ".pkgflare", "runtime", "cf-build-"))).toBe(true);
  await expect(readFile(join(build, ".cloudflare/output/v1/config.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(first.stateFile, "utf8")).toBe(before);
});

it("does not fall back or mutate when cf reports an existing Worker", async () => {
  const cwd = await project();
  const run = vi.fn<CommandRunner>().mockResolvedValue(ok([]));
  await expect(
    deploy({ cwd, assetsDirectory: resolve("dist"), cli: "cf", runner: run }),
  ).rejects.toThrow("--adopt-existing");
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]?.[0].slice(0, 3)).toEqual(["workers", "versions", "list"]);
});

it("does not touch cf when the selected account conflicts", async () => {
  const cwd = await project();
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "f".repeat(32));
  const run = vi.fn<CommandRunner>();
  await expect(deploy({ cwd, cli: "cf", runner: run })).rejects.toThrow("does not match");
  expect(run).not.toHaveBeenCalled();
});

it("blocks upload if cf reports a failed migration with a zero exit status", async () => {
  const cwd = await project();
  const runner = vi
    .fn<CommandRunner>()
    .mockResolvedValueOnce(absent)
    .mockResolvedValueOnce(ok([{ name: "acme-registry-metadata", uuid }]))
    .mockResolvedValueOnce(ok({ buckets: [{ name: "acme-registry-packages" }] }))
    .mockResolvedValueOnce(ok([{ name: "0001_initial.sql", status: "❌" }]));
  await expect(
    deploy({ cwd, assetsDirectory: resolve("dist"), cli: "cf", runner, adoptExisting: true }),
  ).rejects.toThrow("migration success");
  expect(runner).toHaveBeenCalledTimes(4);
});

it("retries one temporary Worker lookup failure and never treats an outage as absence", async () => {
  const outage = {
    exitCode: 1,
    stdout: "",
    stderr: 'notice\n{"error":{"kind":"api","status":503,"message":"private"}}',
  };
  const run = vi
    .fn<CommandRunner>()
    .mockResolvedValueOnce(outage)
    .mockResolvedValueOnce(absent)
    .mockResolvedValue(outage);
  const client = cfClient(run, ".", "state.json", account);
  expect(await client.workerExists("worker")).toBe(false);
  await expect(client.workerExists("worker")).rejects.toThrow("HTTP 503");
  expect(run).toHaveBeenCalledTimes(4);
});
it.each([403, 404])("does not retry or accept an ambiguous HTTP %i", async (status) => {
  const run = vi.fn<CommandRunner>().mockResolvedValue({
    ...absent,
    stderr: JSON.stringify({
      error: { kind: "api", status, errors: [{ code: 10007 }, { code: 10090 }] },
    }),
  });
  await expect(cfClient(run, ".", "state.json", account).workerExists("worker")).rejects.toThrow(
    "HTTP " + status,
  );
  expect(run).toHaveBeenCalledTimes(1);
});
