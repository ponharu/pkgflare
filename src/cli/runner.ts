import { stripVTControlCharacters } from "node:util";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  arguments_: readonly string[],
  options?: {
    cwd?: string;
    allowFailure?: boolean;
    silent?: boolean;
    env?: Record<string, string>;
  },
) => Promise<CommandResult>;

function wranglerEntry(): string {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");
}

export function createCfRunner(cwd: string): CommandRunner {
  const require = createRequire(import.meta.url);
  return createCommandRunner(
    cwd,
    join(dirname(require.resolve("cf/package.json")), "bin", "cf"),
    "cf",
  );
}

export function createWranglerRunner(cwd: string): CommandRunner {
  return createCommandRunner(cwd, wranglerEntry(), "Wrangler");
}

export function createCommandRunner(cwd: string, entry: string, cli: string): CommandRunner {
  return async (arguments_, options = {}) => {
    const result = await new Promise<CommandResult>((resolve, reject) => {
      const child = spawn(process.execPath, [entry, ...arguments_], {
        cwd: options.cwd ?? cwd,
        // Keep the pinned cf executable even when a project has a different local installation.
        env: { ...process.env, ...options.env, ...(cli === "cf" ? { CF_DELEGATION: "1" } : {}) },
        shell: false,
        stdio: ["inherit", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (!options.silent) process.stdout.write(chunk);
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        if (!options.silent) process.stderr.write(chunk);
      });
      child.once("error", reject);
      child.once("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
    });

    if (result.exitCode !== 0 && !options.allowFailure) {
      throw commandFailure(cli, arguments_, result);
    }
    return result;
  };
}

// cf may emit progress before its final JSON error. Never expose arbitrary output.
export function cfFailure(stderr: string) {
  try {
    const last = stripVTControlCharacters(stderr).trim().split("\n").at(-1);
    const payload = JSON.parse(last ?? "") as {
      error?: { kind?: unknown; status?: unknown; errors?: Array<{ code?: unknown }> };
    };
    const error = payload?.error;
    const status = error?.status;
    const errors = error?.errors;
    const code = Array.isArray(errors) ? errors[0]?.code : undefined;
    return {
      singleError: Array.isArray(errors) && errors.length === 1,
      api: error?.kind === "api",
      status:
        typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
          ? status
          : undefined,
      code: typeof code === "number" && Number.isSafeInteger(code) ? code : undefined,
    };
  } catch {
    return undefined;
  }
}

export function commandFailure(cli: string, args: readonly string[], result: CommandResult): Error {
  const stderr = stripVTControlCharacters(result.stderr);
  const failure = cli === "cf" ? cfFailure(stderr) : undefined;
  const code = failure?.code ?? /\[code: (\d{1,10})\]/u.exec(stderr)?.[1];
  const detail =
    (failure?.status ? ` (HTTP ${failure.status})` : "") +
    (code ? ` (Cloudflare code ${code})` : "");
  const operation = args
    .slice(
      0,
      args[0] === "r2" || args[0] === "workers" || args[1] === "migrations"
        ? 3
        : args[0] === "d1" || args[0] === "versions"
          ? 2
          : 1,
    )
    .join(" ");
  const hint =
    cli === "cf" && args[0] === "deploy" && stderr.includes("--force")
      ? "Check for conflicting Worker changes or an active traffic split. Resolve them before retrying. pkgflare does not pass --force."
      : args[0] === "whoami" || args[0] === "auth"
        ? "Check the active login or set accountId explicitly."
        : args[0] === "d1"
          ? "Check the connection, D1 permissions and database settings. For migrations, check the pending SQL."
          : args[0] === "r2"
            ? "Check the connection, deployment account and R2 permissions."
            : "Check the connection, Workers permissions and deployment configuration.";
  return new Error(
    `${cli} command "${operation}" exited with status ${result.exitCode}${detail}. ${hint}`,
  );
}

export function parseCommandJson(output: string): unknown {
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throw new Error("Deployment CLI returned invalid JSON");
  }
}
