import { createServer } from "node:http";
import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

interface CommandOptions {
  cwd: string;
  silent?: boolean;
}

async function command(
  program: string,
  arguments_: string[],
  options: CommandOptions,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(program, arguments_, {
      cwd: options.cwd,
      env: process.env,
      shell: false,
      stdio: options.silent ? "ignore" : "inherit",
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${program} exited with status ${String(code ?? 1)}`));
    });
  });
}

const root = process.cwd();
const temporaryDirectory = await mkdtemp(join(tmpdir(), "pkgflare-package-test-"));

try {
  const packDirectory = join(temporaryDirectory, "pack");
  const projectDirectory = join(temporaryDirectory, "project");
  await Promise.all([mkdir(packDirectory), mkdir(projectDirectory)]);

  await command("npm", ["pack", "--ignore-scripts", "--pack-destination", packDirectory], {
    cwd: root,
  });
  const archiveName = (await readdir(packDirectory)).find((name) => name.endsWith(".tgz"));
  if (archiveName === undefined) throw new Error("npm pack did not produce an archive");
  const archive = join(packDirectory, archiveName);

  await writeFile(
    join(projectDirectory, "package.json"),
    `${JSON.stringify({ name: "pkgflare-package-test", private: true }, null, 2)}\n`,
  );
  await command(
    "npm",
    [
      "exec",
      "--yes",
      "--ignore-scripts",
      "--registry=https://registry.npmjs.org",
      "--cache",
      join(temporaryDirectory, "bootstrap-cache"),
      `--package=${archive}`,
      "--",
      "pkgflare",
      "auth",
      "github",
      "--help",
    ],
    { cwd: projectDirectory },
  );
  if ((await readdir(projectDirectory)).includes("node_modules")) {
    throw new Error("CLI bootstrap unexpectedly installed project dependencies");
  }
  await command("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", archive], {
    cwd: projectDirectory,
    silent: true,
  });

  // Consumers do not inherit this repository's lockfile or root overrides.
  const installedPackage = join(projectDirectory, "node_modules", "@ponharu", "pkgflare");
  await Promise.all([
    readFile(join(installedPackage, "docs", "specification.md"), "utf8"),
    readFile(join(installedPackage, "migrations", "0001_initial.sql"), "utf8"),
  ]);
  await command(process.execPath, [join(installedPackage, "dist", "cli.js"), "--help"], {
    cwd: projectDirectory,
  });

  // Exercise the packaged chunks and pinned cf executable without touching a live account.
  const accountId = "0123456789abcdef0123456789abcdef";
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.method + " " + request.url);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ success: true, result: [], errors: [], messages: [] }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing local API address");
    const url = "http://127.0.0.1:" + address.port;
    await writeFile(
      join(projectDirectory, "pkgflare.config.ts"),
      "export default " +
        JSON.stringify({
          name: "pkgflare-package-test",
          accountId,
          scopes: ["@acme"],
          auth: { provider: "secrets", tokens: [{ binding: "READ_TOKEN", permissions: ["read"] }] },
        }),
    );
    const failure = await promisify(execFile)(
      process.execPath,
      [join(installedPackage, "dist", "cli.js"), "deploy", "--cli", "cf"],
      {
        cwd: projectDirectory,
        env: {
          ...process.env,
          CLOUDFLARE_API_TOKEN: "test-token",
          CLOUDFLARE_ACCOUNT_ID: accountId,
          CLOUDFLARE_API_BASE_URL: url,
          CF_API_BASE_URL: url,
        },
      },
    ).then(
      () => "",
      (error: { stderr: string }) => error.stderr,
    );
    if (
      !failure.includes("Worker already exists") ||
      requests.length !== 1 ||
      requests[0] !== `GET /accounts/${accountId}/workers/workers/pkgflare-package-test/versions`
    )
      throw new Error("Packaged cf client did not stop at the existing Worker");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }

  const wranglerConfig = join(projectDirectory, "wrangler.json");
  await writeFile(
    wranglerConfig,
    `${JSON.stringify(
      {
        $schema:
          "https://raw.githubusercontent.com/cloudflare/workers-sdk/main/packages/wrangler/config-schema.json",
        name: "pkgflare-package-test",
        main: relative(projectDirectory, join(installedPackage, "dist", "worker.js")),
        compatibility_date: "2026-08-01",
        vars: {
          PKGFLARE_CONFIG: JSON.stringify({
            name: "pkgflare-package-test",
            scopes: ["@acme"],
            auth: {
              provider: "secrets",
              tokens: [{ binding: "READ_TOKEN", permissions: ["read"] }],
            },
          }),
        },
        d1_databases: [
          {
            binding: "PKGFLARE_DB",
            database_name: "pkgflare-package-test-metadata",
            database_id: "00000000-0000-0000-0000-000000000000",
          },
        ],
        r2_buckets: [{ binding: "PKGFLARE_BUCKET", bucket_name: "pkgflare-package-test-packages" }],
      },
      null,
      2,
    )}\n`,
  );

  const projectRequire = createRequire(join(projectDirectory, "package.json"));
  const wranglerPackage = projectRequire.resolve("wrangler/package.json");
  await command(
    process.execPath,
    [
      join(dirname(wranglerPackage), "bin", "wrangler.js"),
      "deploy",
      "--dry-run",
      "--no-bundle",
      "--config",
      wranglerConfig,
      "--outdir",
      join(projectDirectory, "dry-run"),
    ],
    { cwd: projectDirectory },
  );
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}
