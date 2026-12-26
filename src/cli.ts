import { checkNewRoute } from "./cli/registry-ready.js";
import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { deploymentSummary } from "./cli/deploy-summary.js";
import { deploy } from "./cli/deploy.js";
import { requestGithubOidcToken } from "./cli/github-oidc.js";

function parseOptions<T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  const parsed = parseArgs({
    args,
    options: { ...options, help: { type: "boolean", short: "h" } },
    strict: true,
    allowPositionals: false,
    tokens: true,
  });
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error(`option --${token.name} may only be specified once`);
    if (token.value === "") throw new Error(`--${token.name} requires a non-empty value`);
    seen.add(token.name);
  }
  return parsed.values;
}

function help(): void {
  process.stdout.write(
    `pkgflare\n\nUsage:\n  pkgflare deploy [--cli wrangler|cf] [--config <path>] [--secrets-file <path>] [--adopt-existing]\n  pkgflare auth github --audience <audience>\n  pkgflare init\n  pkgflare token generate\n`,
  );
}

async function init(cwd: string): Promise<void> {
  const path = resolve(cwd, "pkgflare.config.ts");
  const file = await open(path, "wx").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error("pkgflare.config.ts already exists");
    throw error;
  });
  await file.writeFile(
    `import { defineConfig } from "@ponharu/pkgflare";\n\nexport default defineConfig({\n  name: "acme-registry",\n  scopes: ["@acme"],\n  auth: {\n    provider: "secrets",\n    tokens: [\n      { binding: "PKGFLARE_READ_TOKEN", permissions: ["read"] },\n      { binding: "PKGFLARE_PUBLISH_TOKEN", permissions: ["publish"] },\n    ],\n  },\n});\n`,
  );
  await file.close();
  process.stdout.write("Created pkgflare.config.ts\n");
}

async function main(arguments_: string[]): Promise<void> {
  const [command, subcommand] = arguments_;
  if (command === undefined || command === "--help" || command === "-h") {
    parseOptions(arguments_, {});
    help();
    return;
  }
  if (command === "deploy") {
    const options = parseOptions(arguments_.slice(1), {
      cli: { type: "string" },
      config: { type: "string" },
      "secrets-file": { type: "string" },
      "adopt-existing": { type: "boolean" },
    });
    if (options.help) return help();
    const cli = options.cli ?? "wrangler";
    if (cli !== "wrangler" && cli !== "cf") throw new Error("--cli must be wrangler or cf");
    const configFile = options.config;
    const secretsFile = options["secrets-file"];
    const adoptExisting = options["adopt-existing"] ?? false;
    const result = await deploy({
      cli,
      cwd: process.cwd(),
      ...(configFile === undefined ? {} : { configFile }),
      ...(secretsFile === undefined ? {} : { secretsFile }),
      adoptExisting,
    });
    if (result.newWorkersDevRoute)
      await checkNewRoute(result.registryUrl, (message) => process.stderr.write(message + "\n"));
    process.stdout.write(deploymentSummary(result, process.cwd(), cli));
    return;
  }
  if (command === "init") {
    const options = parseOptions(arguments_.slice(1), {});
    if (options.help) return help();
    await init(process.cwd());
    return;
  }
  if (command === "auth" && subcommand === "github") {
    const options = parseOptions(arguments_.slice(2), { audience: { type: "string" } });
    if (options.help) return help();
    const token = await requestGithubOidcToken(options.audience);
    process.stdout.write(`${token}\n`);
    return;
  }
  if (command === "token" && subcommand === "generate") {
    const options = parseOptions(arguments_.slice(2), {});
    if (options.help) return help();
    let binary = "";
    for (const byte of randomBytes(32)) binary += String.fromCharCode(byte);
    const token = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    process.stdout.write(`${token}\n`);
    return;
  }
  if (command === "auth" || command === "token") {
    const options = parseOptions(arguments_.slice(1), {});
    if (options.help) return help();
    throw new Error(`${command} requires a subcommand`);
  }
  throw new Error(`unknown command: ${arguments_.join(" ")}`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`pkgflare: ${message}\n`);
  process.exitCode = 1;
});
