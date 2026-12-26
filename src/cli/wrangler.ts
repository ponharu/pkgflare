import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  d1Binding,
  r2Binding,
  withTemporaryJson,
  type DeploymentClient,
  type DeploymentState,
} from "./deployment-client.js";
import { parseCommandJson, commandFailure, type CommandRunner } from "./runner.js";

function configArguments(stateFile: string, cwd: string): string[] {
  return ["--config", relative(cwd, stateFile)];
}

async function recoverD1(
  runner: CommandRunner,
  databaseName: string,
  configArgs: readonly string[],
): Promise<string | null> {
  const result = await runner(["d1", "list", "--json", ...configArgs], { silent: true });
  const entries: unknown = parseCommandJson(result.stdout);
  if (!Array.isArray(entries)) throw new Error("Wrangler returned invalid D1 database information");
  const matches = entries.filter((entry) => {
    if (typeof entry?.name !== "string" || entry.name.trim() === "") {
      throw new Error("Wrangler returned invalid D1 database information");
    }
    if (entry.name === databaseName) return true;
    if (typeof entry.uuid !== "string" || entry.uuid.trim() === "") {
      throw new Error("Wrangler returned invalid D1 database information");
    }
    return false;
  });
  if (matches.length > 1) throw new Error(`multiple D1 databases are named ${databaseName}`);
  const match: { uuid?: unknown } | undefined = matches[0];
  if (match === undefined) return null;
  if (typeof match.uuid !== "string" || match.uuid.trim() === "") {
    throw new Error(`Wrangler returned an invalid ID for the ${databaseName} D1 database`);
  }
  return match.uuid;
}

async function recoverR2(
  runner: CommandRunner,
  bucketName: string,
  accountId: string,
): Promise<boolean> {
  const result = await runner(["r2", "bucket", "list"], {
    silent: true,
    allowFailure: true,
    env: { CLOUDFLARE_ACCOUNT_ID: accountId },
  });
  if (result.exitCode !== 0) {
    throw commandFailure("Wrangler", ["r2", "bucket", "list"], result);
  }
  const output = stripVTControlCharacters(result.stdout);
  const marker = "Listing buckets...";
  const markerIndex = output.indexOf(marker);
  if (markerIndex === -1) throw new Error("Wrangler returned invalid R2 bucket information");
  const listing = output.slice(markerIndex + marker.length).trim();
  if (listing === "") return false;
  const names = listing.split(/\n\s*\n/u).map((record) => {
    const match =
      /^name:\s+([a-z0-9][a-z0-9-]{1,61}[a-z0-9])\r?\ncreation_date:\s+\S[^\r\n]*$/u.exec(
        record.trim(),
      );
    if (match?.[1] === undefined)
      throw new Error("Wrangler returned invalid R2 bucket information");
    return match[1];
  });
  return names.includes(bucketName);
}

function accountsFromWhoami(value: unknown): string[] {
  if (
    typeof value !== "object" ||
    value === null ||
    !("loggedIn" in value) ||
    value.loggedIn !== true ||
    !("accounts" in value) ||
    !Array.isArray(value.accounts)
  ) {
    throw new Error("Wrangler returned invalid account information");
  }
  return value.accounts.map((account: unknown) => {
    if (
      typeof account !== "object" ||
      account === null ||
      !("id" in account) ||
      typeof account.id !== "string" ||
      !/^[a-f0-9]{32}$/u.test(account.id)
    ) {
      throw new Error("Wrangler returned invalid account information");
    }
    return account.id;
  });
}

export async function resolveAccountId(
  runner: CommandRunner,
  configuredAccountId: string | undefined,
): Promise<string> {
  if (configuredAccountId !== undefined) return configuredAccountId;
  const result = await runner(["whoami", "--json"], { silent: true });
  const accounts = accountsFromWhoami(parseCommandJson(result.stdout));
  if (accounts.length > 1) {
    throw new Error("accountId is required when Wrangler credentials can access multiple accounts");
  }
  const account = accounts[0];
  if (account === undefined)
    throw new Error("Wrangler credentials do not provide a Cloudflare account");
  return account;
}

async function workerExists(
  runner: CommandRunner,
  workerName: string,
  configArgs: readonly string[],
): Promise<boolean> {
  const result = await runner(["versions", "list", "--name", workerName, "--json", ...configArgs], {
    silent: true,
    allowFailure: true,
  });
  if (result.exitCode === 0) return true;
  if (/\[code: 10007\]/u.test(stripVTControlCharacters(result.stderr))) return false;
  throw new Error(
    `unable to inspect the ${workerName} Worker with the current credentials. ${commandFailure("Wrangler", ["versions", "list"], result).message}`,
  );
}

export function wranglerClient(
  runner: CommandRunner,
  cwd: string,
  stateFile: string,
  accountId: string,
): DeploymentClient {
  const configArgs = configArguments(stateFile, cwd);
  // Wrangler edits its config in place. Import only the requested binding from a disposable copy.
  async function createResource(state: DeploymentState, args: string[]): Promise<DeploymentState> {
    return withTemporaryJson(stateFile, state, async (temporary) => {
      await runner([...args, "--update-config", ...configArguments(temporary, cwd)]);
      return parseCommandJson(await readFile(temporary, "utf8")) as DeploymentState;
    });
  }

  return {
    findD1: (name) => recoverD1(runner, name, configArgs),
    findR2: (name) => recoverR2(runner, name, accountId),
    workerExists: (name) => workerExists(runner, name, configArgs),
    async createD1(d1Name, state) {
      const database = (
        await createResource(state, ["d1", "create", d1Name, "--binding", d1Binding])
      ).d1_databases.find((entry) => entry.binding === d1Binding);
      if (
        database?.database_name !== d1Name ||
        typeof database.database_id !== "string" ||
        database.database_id.trim() === ""
      ) {
        throw new Error("Wrangler returned an invalid D1 binding");
      }

      return database.database_id;
    },
    async createR2(r2Name, state) {
      const bucket = (
        await createResource(state, ["r2", "bucket", "create", r2Name, "--binding", r2Binding])
      ).r2_buckets.find((entry) => entry.binding === r2Binding);
      if (bucket?.bucket_name !== r2Name)
        throw new Error("Wrangler returned an invalid R2 binding");
    },
    async migrate() {
      await runner(["d1", "migrations", "apply", d1Binding, "--remote", ...configArgs]);
    },
    async publish(_state, secretsFile) {
      const args = ["deploy", "--no-bundle", ...configArgs];
      if (secretsFile !== undefined) args.push("--secrets-file", secretsFile);
      return (await runner(args)).stdout;
    },
  };
}
