import {
  getWorkerBundleDir,
  writeRootConfig,
  writeWorkerConfig,
} from "@cloudflare/build-output-utils";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { DeploymentClient, DeploymentState } from "./deployment-client.js";
import { cfFailure, commandFailure, parseCommandJson, type CommandRunner } from "./runner.js";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid cf response");
  return value as Record<string, unknown>;
}

function metadata(stderr: string): Record<string, unknown> {
  const line = stripVTControlCharacters(stderr)
    .split("\n")
    .find((entry) => entry.startsWith("result_info:"));
  return line ? record(parseCommandJson(line.slice("result_info:".length))) : {};
}

function databaseId(value: unknown, name: string): string {
  const row = record(value);
  if (row.name !== name || typeof row.uuid !== "string" || !row.uuid.trim())
    throw new Error("Invalid cf D1 identifier");
  return row.uuid;
}

async function writeBuildOutput(
  root: string,
  state: DeploymentState,
  directory: string,
): Promise<void> {
  const db = state.d1_databases.find((entry) => entry.binding === "PKGFLARE_DB");
  const bucket = state.r2_buckets.find((entry) => entry.binding === "PKGFLARE_BUCKET");
  if (!db?.database_id || !bucket?.bucket_name || !state.account_id)
    throw new Error("Incomplete deployment state");
  await writeRootConfig({
    root,
    buildContext: { isPreview: false, mode: undefined },
    settings: { accountId: state.account_id },
  });
  const bundle = getWorkerBundleDir(root);
  await mkdir(bundle, { recursive: true });
  for (const name of ["worker.js", "worker.js.map"])
    await copyFile(join(directory, "runtime", name), join(bundle, name));
  await writeWorkerConfig({
    root,
    config: {
      name: state.name,
      compatibilityDate: state.compatibility_date,
      workersDev: state.workers_dev,
      ...(state.routes ? { domains: state.routes.map((route) => route.pattern) } : {}),
      env: {
        PKGFLARE_CONFIG: { type: "text", value: state.vars.PKGFLARE_CONFIG },
        PKGFLARE_DB: { type: "d1", id: db.database_id },
        PKGFLARE_BUCKET: { type: "r2", name: bucket.bucket_name },
      },
    },
    manifest: {
      type: "complete",
      mainModule: "worker.js",
      modules: { "worker.js": { type: "esm" }, "worker.js.map": { type: "sourcemap" } },
    },
  });
}

export async function cfAccount(run: CommandRunner): Promise<string> {
  const result = await run(["auth", "whoami", "--json"], { silent: true, env: { CI: "true" } });
  const account = record(parseCommandJson(result.stdout));
  if (
    account.authenticated !== true ||
    account.tokenValid === false ||
    !Array.isArray(account.accounts) ||
    account.accounts.length !== 1
  ) {
    throw new Error(
      "cf could not identify a single account. Check cf auth whoami or set accountId explicitly.",
    );
  }
  const id = record(account.accounts[0]).id;
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/u.test(id))
    throw new Error("Invalid cf account ID");
  return id;
}

export function cfClient(
  run: CommandRunner,
  cwd: string,
  stateFile: string,
  accountId: string,
): DeploymentClient {
  const directory = dirname(stateFile);
  const env = { CLOUDFLARE_ACCOUNT_ID: accountId, CI: "true" };
  const options = { silent: true, env };
  return {
    async findD1(name) {
      let found: string | null = null;
      for (let page = 1; ; page++) {
        const result = await run(["d1", "list", "--name", name, "--page", String(page)], options);
        const rows: unknown = parseCommandJson(result.stdout);
        if (!Array.isArray(rows)) throw new Error("Invalid cf D1 list");
        for (const row of rows) {
          const entry = record(row);
          if (typeof entry.name !== "string" || !entry.name) throw new Error("Invalid cf D1 name");
          if (entry.name !== name) continue;
          if (found !== null) throw new Error(`multiple D1 databases are named ${name}`);
          found = databaseId(entry, name);
        }
        const info = metadata(result.stderr);
        let pages = info.total_pages;
        if (pages === undefined && info.total_count !== undefined) {
          const total = info.total_count,
            size = info.per_page;
          if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
            throw new Error("Invalid cf D1 total");
          if (total === rows.length && page === 1) return found;
          if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0)
            throw new Error("Invalid cf D1 page size");
          pages = Math.ceil(total / size);
        }
        if (pages === undefined) return found;
        if (
          typeof pages !== "number" ||
          !Number.isSafeInteger(pages) ||
          pages < 0 ||
          (info.page !== undefined && info.page !== page)
        )
          throw new Error("Invalid cf D1 pagination");
        if (page >= pages) return found;
      }
    },
    async findR2(name) {
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (;;) {
        const result = await run(
          [
            "r2",
            "buckets",
            "list",
            "--name-contains",
            name,
            ...(cursor ? ["--cursor", cursor] : []),
          ],
          options,
        );
        const body = record(parseCommandJson(result.stdout));
        if (!Array.isArray(body.buckets)) throw new Error("Invalid cf R2 list");
        for (const bucket of body.buckets) {
          const candidate = record(bucket).name;
          if (typeof candidate !== "string" || !candidate)
            throw new Error("Invalid cf R2 bucket name");
          if (candidate === name) return true;
        }
        const next = metadata(result.stderr).cursor ?? body.cursor;
        if (next === undefined || next === null || next === "") return false;
        if (typeof next !== "string" || seen.has(next)) throw new Error("Invalid cf R2 pagination");
        cursor = next;
        seen.add(next);
      }
    },
    async workerExists(name) {
      const args = ["workers", "versions", "list", "--worker", name];
      for (let attempt = 0; ; attempt++) {
        const result = await run(args, { ...options, allowFailure: true });
        if (result.exitCode === 0) return true;
        const failure = cfFailure(result.stderr);
        if (
          failure?.api &&
          failure.status === 404 &&
          failure.singleError &&
          (failure.code === 10007 || failure.code === 10090)
        )
          return false;
        if (
          attempt === 0 &&
          failure?.api &&
          failure.status !== undefined &&
          [502, 503, 504].includes(failure.status)
        ) {
          await delay(1000);
          continue;
        }
        throw new Error(
          "Unable to verify the Worker. " + commandFailure("cf", args, result).message,
        );
      }
    },
    async createD1(name) {
      const result = await run(["d1", "create", "--name", name], options);
      return databaseId(parseCommandJson(result.stdout), name);
    },
    async createR2(name) {
      const result = await run(["r2", "buckets", "create", "--name", name], options);
      if (record(parseCommandJson(result.stdout)).name !== name)
        throw new Error("Invalid cf R2 creation result");
    },
    async migrate(state) {
      const db = state.d1_databases.find((entry) => entry.binding === "PKGFLARE_DB");
      if (!db?.database_id) throw new Error("Missing D1 database ID");
      const response = await run(
        ["d1", "migrations", "apply", db.database_id, "--dir", join(directory, "migrations")],
        options,
      );
      const applied = parseCommandJson(response.stdout);
      if (!Array.isArray(applied) || applied.some((row) => record(row).status !== "✅"))
        throw new Error(
          "cf failed to confirm D1 migration success. Check the migration history before retrying.",
        );
    },
    async publish(state, secretsFile) {
      const root = await mkdtemp(join(directory, "runtime", "cf-build-"));
      try {
        await writeBuildOutput(root, state, directory);
        const result = await run(
          [
            "deploy",
            "--prebuilt",
            "--no-provision",
            ...(secretsFile ? ["--secrets-file", resolve(cwd, secretsFile)] : []),
          ],
          { ...options, cwd: root },
        );
        return stripVTControlCharacters(result.stdout + "\n" + result.stderr);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}
