import { relative } from "node:path";
import type { DeployResult } from "./deploy.js";

export function deploymentSummary(
  result: DeployResult,
  cwd: string,
  cli: "wrangler" | "cf" = "wrangler",
): string {
  const statePath = relative(cwd, result.stateFile);
  const lines = ["", `Deployment state: ${statePath}`];
  if (result.registryUrl !== null) lines.push(`Registry: ${result.registryUrl}`);
  if (result.secretBindings.length > 0) {
    lines.push("", "Register each token secret if it was not supplied during deploy:");
    if (cli === "cf") {
      lines.push(
        "  Provide " +
          result.secretBindings.join(", ") +
          " in the Secrets file and rerun with --cli cf --secrets-file <path>.",
      );
    } else {
      for (const binding of result.secretBindings) {
        lines.push(`  npx wrangler secret put ${binding} --config ${statePath}`);
      }
    }
  }
  if (result.registryUrl !== null) {
    const host = new URL(result.registryUrl).host;
    lines.push("", ".npmrc:");
    for (const scope of result.scopes) {
      lines.push(`  ${scope}:registry=${result.registryUrl}`);
    }
    lines.push(`  //${host}/:_authToken=\${NPM_TOKEN}`);
  }
  return lines.join("\n") + "\n";
}
