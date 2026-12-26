import {
  d1Binding,
  r2Binding,
  withTemporaryJson,
  type DeploymentClient,
  type DeploymentState,
} from "./deployment-client.js";
import { resolveAccountId, wranglerClient } from "./wrangler.js";
import {
  access,
  constants,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { lt } from "semver";
import type { NormalizedConfig } from "../config.js";
import { loadConfig } from "./config-loader.js";
import { createCfRunner, createWranglerRunner, type CommandRunner } from "./runner.js";

const stateDirectoryName = ".pkgflare";
const stateFileName = "wrangler.json";
const ownershipFileName = "ownership.json";
interface OwnershipState {
  account_id: string;
  worker_name: string;
}

export interface DeployOptions {
  cli?: "cf" | "wrangler";
  cwd: string;
  configFile?: string;
  secretsFile?: string;
  adoptExisting?: boolean;
  runner?: CommandRunner;
  assetsDirectory?: string;
}

export interface DeployResult {
  registryUrl: string | null;
  newWorkersDevRoute: boolean;
  stateFile: string;
  secretBindings: string[];
  scopes: string[];
}

function packageRoot(): string {
  return dirname(fileURLToPath(import.meta.url));
}

function stateFor(
  config: NormalizedConfig,
  accountId: string,
  previous?: DeploymentState,
): DeploymentState {
  if (previous?.account_id !== undefined && previous.account_id !== accountId) {
    throw new Error("authenticated Cloudflare account does not match the deployment state");
  }
  const state: DeploymentState = {
    $schema:
      "https://raw.githubusercontent.com/cloudflare/workers-sdk/main/packages/wrangler/config-schema.json",
    account_id: accountId,
    name: config.name,
    main: "runtime/worker.js",
    compatibility_date: "2026-08-01",
    workers_dev: config.hostname === undefined,
    vars: { PKGFLARE_CONFIG: JSON.stringify(config) },
    d1_databases: previous?.d1_databases ?? [],
    r2_buckets: previous?.r2_buckets ?? [],
  };
  if (config.hostname !== undefined) {
    state.routes = [{ pattern: config.hostname, custom_domain: true }];
  }
  return state;
}

async function readState(
  path: string,
  config: NormalizedConfig,
): Promise<DeploymentState | undefined> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const state = JSON.parse(contents) as DeploymentState;
  if (state.name !== config.name) {
    throw new Error(
      `existing deployment state belongs to ${state.name}; remove ${stateDirectoryName} only after verifying the remote resources`,
    );
  }
  return state;
}

function writeState(path: string, state: DeploymentState | OwnershipState): Promise<void> {
  return withTemporaryJson(path, state, (temporary) => rename(temporary, path));
}

async function readWorkerOwnership(
  path: string,
  workerName: string,
  accountId: string,
): Promise<boolean> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const ownership = JSON.parse(contents) as Partial<OwnershipState>;
  if (ownership.worker_name !== workerName || ownership.account_id !== accountId) {
    throw new Error("deployment ownership state does not match the configured Worker and account");
  }
  return true;
}

async function writeWorkerOwnership(
  path: string,
  workerName: string,
  accountId: string,
): Promise<void> {
  const ownership: OwnershipState = { account_id: accountId, worker_name: workerName };
  await writeState(path, ownership);
}

async function copyRuntimeFiles(stateDirectory: string, root: string): Promise<void> {
  const runtimeDirectory = join(stateDirectory, "runtime");
  const migrationsDirectory = join(stateDirectory, "migrations");
  await Promise.all([
    mkdir(runtimeDirectory, { recursive: true }),
    mkdir(migrationsDirectory, { recursive: true }),
  ]);
  const sourceMigrations = resolve(root, "..", "migrations");
  const migrationFiles = (await readdir(sourceMigrations, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name);
  // oxlint-disable-next-line unicorn/no-array-sort -- this array has just been created locally
  migrationFiles.sort();
  if (migrationFiles.length === 0) throw new Error("pkgflare package contains no D1 migrations");
  await Promise.all([
    copyFile(join(root, "worker.js"), join(runtimeDirectory, "worker.js")),
    copyFile(join(root, "worker.js.map"), join(runtimeDirectory, "worker.js.map")),
    ...migrationFiles.map((file) =>
      copyFile(join(sourceMigrations, file), join(migrationsDirectory, file)),
    ),
  ]);
  await writeFile(join(stateDirectory, ".gitignore"), "runtime/\nmigrations/\n", {
    flag: "wx",
  }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
}

async function verifyWorkerOwnership(
  workerName: string,
  client: DeploymentClient,
  adoptExisting: boolean,
): Promise<boolean> {
  const exists = await client.workerExists(workerName);
  if (exists && !adoptExisting) {
    throw new Error(
      `the ${workerName} Worker already exists; verify it, then rerun with --adopt-existing`,
    );
  }
  return exists;
}

async function ensureResources(
  state: DeploymentState,
  stateFile: string,
  client: DeploymentClient,
  adoptExisting: boolean,
): Promise<DeploymentState> {
  const d1Name = `${state.name}-metadata`;
  const r2Name = `${state.name}-packages`;

  const configuredD1 = state.d1_databases.filter((database) => database.binding === d1Binding);
  const configuredR2 = state.r2_buckets.filter((bucket) => bucket.binding === r2Binding);
  const selectedD1 = configuredD1[0];
  const selectedR2 = configuredR2[0];
  if (
    configuredD1.length > 1 ||
    (selectedD1 !== undefined &&
      (selectedD1.database_name !== d1Name ||
        typeof selectedD1.database_id !== "string" ||
        !selectedD1.database_id.trim()))
  ) {
    throw new Error(`${d1Binding} must reference the ${d1Name} D1 database`);
  }
  if (configuredR2.length > 1 || (selectedR2 !== undefined && selectedR2.bucket_name !== r2Name)) {
    throw new Error(`${r2Binding} must reference the ${r2Name} R2 bucket`);
  }

  const recoveredD1 = selectedD1 === undefined ? await client.findD1(d1Name) : null;
  if (recoveredD1 && !adoptExisting) {
    throw new Error(
      `the ${d1Name} D1 database already exists; verify it, then rerun with --adopt-existing`,
    );
  }
  const recoveredR2 = selectedR2 === undefined ? await client.findR2(r2Name) : null;
  if (recoveredR2 && !adoptExisting) {
    throw new Error(
      `the ${r2Name} R2 bucket already exists; verify it, then rerun with --adopt-existing`,
    );
  }

  if (selectedD1 === undefined) {
    const id = recoveredD1 ?? (await client.createD1(d1Name, state));
    state.d1_databases.push({
      binding: d1Binding,
      database_name: d1Name,
      database_id: id,
      migrations_dir: "migrations",
    });
    await writeState(stateFile, state);
  }
  if (selectedR2 === undefined) {
    if (!recoveredR2) await client.createR2(r2Name, state);
    state.r2_buckets.push({ binding: r2Binding, bucket_name: r2Name });
  }
  state.d1_databases = state.d1_databases.map((database) =>
    database.binding === d1Binding ? { ...database, migrations_dir: "migrations" } : database,
  );
  await writeState(stateFile, state);
  return state;
}

function deploymentUrl(output: string, config: NormalizedConfig): string | null {
  if (config.hostname !== undefined) return `https://${config.hostname}`;
  const urls = output.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev(?![a-z0-9.-])/gu);
  return urls?.find((url) => url.startsWith("https://" + config.name + ".")) ?? null;
}

export async function deploy(options: DeployOptions): Promise<DeployResult> {
  if (lt(process.versions.node, "22.19.0")) {
    throw new Error("pkgflare deploy requires Node.js 22.19.0 or later");
  }
  const cwd = resolve(options.cwd);
  if (options.secretsFile !== undefined) {
    const path = resolve(cwd, options.secretsFile);
    if ((await stat(path)).isDirectory())
      throw new Error("--secrets-file cannot point to a directory");
    await access(path, constants.R_OK);
  }
  const config = await loadConfig(cwd, options.configFile);
  const stateDirectory = join(cwd, stateDirectoryName);
  const stateFile = join(stateDirectory, stateFileName);
  const ownershipFile = join(stateDirectory, ownershipFileName);
  await mkdir(stateDirectory, { recursive: true });

  const previous = await readState(stateFile, config);
  const cf = options.cli === "cf" ? await import("./cf.js") : undefined;
  const runner = options.runner ?? (cf ? createCfRunner(cwd) : createWranglerRunner(cwd));
  const environmentAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const configuredAccountId = config.accountId ?? previous?.account_id;
  if (
    environmentAccountId !== undefined &&
    configuredAccountId !== undefined &&
    environmentAccountId !== configuredAccountId
  ) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID does not match the configured deployment account");
  }
  const accountId =
    configuredAccountId ??
    environmentAccountId ??
    (await (cf ? cf.cfAccount(runner) : resolveAccountId(runner)));
  if (!/^[a-f0-9]{32}$/u.test(accountId)) throw new Error("Invalid deployment account ID");
  const ownsWorker = await readWorkerOwnership(ownershipFile, config.name, accountId);
  let state = stateFor(config, accountId, previous);
  await writeState(stateFile, state);
  await copyRuntimeFiles(stateDirectory, options.assetsDirectory ?? packageRoot());

  const client = (cf?.cfClient ?? wranglerClient)(runner, cwd, stateFile, accountId);
  const adoptExisting = options.adoptExisting ?? false;
  if (!ownsWorker) await verifyWorkerOwnership(state.name, client, adoptExisting);
  state = await ensureResources(state, stateFile, client, adoptExisting);
  await client.migrate(state);

  const adoptedWorker = ownsWorker
    ? false
    : await verifyWorkerOwnership(state.name, client, adoptExisting);
  if (adoptedWorker) await writeWorkerOwnership(ownershipFile, state.name, accountId);

  const output = await client.publish(state, options.secretsFile);
  if (!ownsWorker && !adoptedWorker)
    await writeWorkerOwnership(ownershipFile, state.name, accountId);
  return {
    registryUrl: deploymentUrl(output, config),
    newWorkersDevRoute: !ownsWorker && !adoptedWorker && config.hostname === undefined,
    stateFile,
    secretBindings: config.auth.tokens.map((token) => token.binding),
    scopes: config.scopes,
  };
}
