import { expect, it } from "vitest";
import { parseCommandJson, commandFailure } from "../../src/cli/runner.js";

it.each([
  [["whoami", "--json"], "login"],
  [["d1", "list", "--json"], "D1 permissions"],
  [["r2", "bucket", "list"], "R2 permissions"],
  [["deploy", "--secrets-file", "private.env"], "Workers permissions"],
] as const)("reports actionable failure information for %j", (args, hint) => {
  const error = commandFailure("Wrangler", args, {
    exitCode: 1,
    stdout: "sensitive output",
    stderr: "sensitive diagnostic [code: 1234]",
  });
  expect(error.message).toContain(hint);
  expect(error.message).toContain("Cloudflare code 1234");
  expect(error.message).not.toMatch(/sensitive|private/);
});

it("does not include suppressed output in a parse error", () => {
  expect(() => parseCommandJson("private diagnostic")).toThrow(
    /^Deployment CLI returned invalid JSON$/u,
  );
});
