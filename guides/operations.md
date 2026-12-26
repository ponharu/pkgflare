# Operating a registry

Run deployment commands in the private project that installs `@ponharu/pkgflare`. Package publication and installation happen in separate projects.

## Costs and setup

Only the registry operator needs a Cloudflare account. Publishers and consumers use the registry URL and their own credentials.

- [Workers Free](https://developers.cloudflare.com/workers/platform/pricing/) includes limited requests and CPU time. Check [Worker limits](https://developers.cloudflare.com/workers/platform/limits/) against the packages you plan to publish.
- [D1](https://developers.cloudflare.com/d1/platform/pricing/) includes free storage and daily read and write allowances. On Workers Free, exceeding a daily allowance can block registry operations until the limit resets.
- [Enable R2](https://developers.cloudflare.com/r2/get-started/) by completing checkout with a [valid payment method](https://developers.cloudflare.com/billing/understand/billing-policy/). [R2 Standard pricing](https://developers.cloudflare.com/r2/pricing/) includes monthly allowances for storage and operations. Usage beyond those allowances incurs charges.

## Cloudflare authentication and domains

Cloudflare deployment credentials manage infrastructure. Registry read and publish tokens authenticate npm clients. They are separate credentials: never put a Cloudflare API token in `.npmrc`.

Run `pkgflare deploy` with Node.js 22.19.0 or later. If you pass `--secrets-file`, the path must point to a readable file or named pipe. Directories are rejected. Relative paths start at the deployment project directory. The selected CLI validates its contents during deployment.

For interactive deployment, use `npx wrangler login`. For CI, store `CLOUDFLARE_API_TOKEN` in the CI secret store and set `accountId` in `pkgflare.config.ts` or supply `CLOUDFLARE_ACCOUNT_ID`. Explicit account selection avoids needing to enumerate accessible accounts. Conflicting account IDs in the environment, configuration, and saved state stop deployment.

A deployment token needs these account permissions for the operations pkgflare performs:

| Permission               | Purpose                                              |
| ------------------------ | ---------------------------------------------------- |
| Workers Scripts: Edit    | Inspect and deploy the Worker and manage its Secrets |
| D1: Edit                 | Find or create the database and apply migrations     |
| Workers R2 Storage: Edit | Inspect or create the package bucket                 |

Scope the token to the deployment account. These are Cloudflare account API permissions; an R2 S3 object-access credential alone cannot provision this registry. See Cloudflare's [permission reference](https://developers.cloudflare.com/fundamentals/api/reference/permissions/) for current permission names and scopes.

For a custom hostname, add `hostname: "packages.example.com"` to the config. The hostname must belong to an active Cloudflare zone in the same account. Give the deployment credentials Zone: Read and Workers Routes: Edit access for that zone in addition to the account permissions. The selected client configures the custom domain; pkgflare disables its `workers.dev` endpoint when a hostname is configured. Follow Cloudflare's [custom domain requirements](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) when choosing the hostname.

Without `hostname`, use the `workers.dev` URL printed by deploy. The account must have a Workers subdomain configured. Keep the chosen registry hostname stable: `.npmrc` entries and existing lockfiles can contain absolute tarball URLs.

## Deploy with Cloudflare CLI

Both `--cli cf` and `--cli wrangler` are supported. Wrangler remains the default. For Cloudflare CLI 1.2.0, authenticate with `npx cf@1.2.0 auth login` or provide `CLOUDFLARE_API_TOKEN`. Set `accountId` in the registry configuration when account discovery is unavailable or ambiguous. The packaged client runs non-interactively and uses the selected account for every resource operation.

For a registry using Secret tokens, prepare the untracked [Secrets file](#ci-deployment-and-updates) described below. Supply it on the initial deployment. For GitHub OIDC alone, omit the file.

```sh
npx pkgflare deploy --cli cf --secrets-file .secrets.env
```

The client applies pending migrations to the saved D1 database ID. It packages the Worker and its bindings in a temporary [Build Output](https://developers.cloudflare.com/cf/projects/) directory, then runs `cf deploy --prebuilt --no-provision`. No project migration is required. Treat a failed deployment as potentially partial. Check the account and saved resource IDs before retrying with the same client. The CLI never switches clients on failure. If Cloudflare reports a conflict, review any dashboard changes and active traffic split before retrying. pkgflare does not pass `--force` to override them.

To switch clients, keep both state files in the same deployment project, verify credentials for the same account, and select `--cli wrangler` or `--cli cf` on the next deployment. Check the registry URL and use a read token to verify a known package after switching. Do not run both clients concurrently.

For named profiles, set `CLOUDFLARE_AUTH_PROFILE` for the command. Each CLI has its own login and profile store. Confirm that both profiles select the intended account before switching.

## Deployment state

Use a private deployment repository and commit:

- `package.json`, the package-manager lockfile, and `pkgflare.config.ts`
- `.pkgflare/wrangler.json`, `.pkgflare/ownership.json`, and `.pkgflare/.gitignore`

The two JSON files contain account/resource identifiers, registry configuration, and Worker ownership state. They contain no Secret values, but expose deployment details. The generated `.gitignore` excludes only copied runtime and migrations; do not ignore the entire `.pkgflare` directory. Do not manually change resource identifiers to point at a different registry.

Keep token files out of Git. If using the secrets-file option below, add `.secrets.env` to the deployment project's `.gitignore` before creating it.

Run only one deployment at a time for each registry. The CLI does not lock state across processes or CI jobs; configure CI concurrency accordingly. Keep the same saved state available on subsequent runs, including any changes after a failed deployment. State files identify resources; they are not backups of package data.

## CI deployment and updates

Install from the committed lockfile, provide Cloudflare credentials through CI secrets, and run:

```sh
npm ci
npx pkgflare deploy
```

For initial token provisioning, a private Wrangler-compatible dotenv file can contain the configured bindings:

```dotenv
PKGFLARE_READ_TOKEN=<read-token>
PKGFLARE_PUBLISH_TOKEN=<publish-token>
```

Generate the values with `pkgflare token generate` and populate the file from your secret store. The placeholders above are not usable tokens. Deploy with:

```sh
npx pkgflare deploy --secrets-file .secrets.env
```

Wrangler applies this file additively; omitted Secrets are preserved. Remove temporary secret files after use. Subsequent deployments can omit `--secrets-file` when the Secrets already exist.

To update pkgflare, review the version's changes, update the dependency and lockfile, and run deploy. The CLI applies pending migrations before replacing the Worker. Migrations must support the previous Worker so a failed Worker deployment can be retried. This does not guarantee arbitrary downgrades to older pkgflare versions; do not remove migration history as a rollback technique.

## Recovering a failed deployment

If a command fails, fix the reported cause and rerun it with the same configuration and saved state. A failure does not undo resources or migrations already created or applied.

If a create command stops after Cloudflare created D1 or R2 but before its identifier was saved, verify that resource before adopting it. If state is missing and a matching resource already exists, pkgflare stops rather than assuming ownership. Verify the account and all three resource names before adoption:

| Resource | Name for `name: "acme-registry"` |
| -------- | -------------------------------- |
| Worker   | `acme-registry`                  |
| D1       | `acme-registry-metadata`         |
| R2       | `acme-registry-packages`         |

Then run:

```sh
npx pkgflare deploy --adopt-existing
```

Before creating either storage resource or applying migrations, pkgflare checks for an unowned Worker and looks up resources missing from local state. It checks an unowned Worker again just before deployment. If a conflict appears during deployment, keep the saved resource IDs and verify the Worker before retrying.

Adoption permits applying migrations and deploying over existing resources; it does not import or validate arbitrary registry data. Use it only for resources intended for this pkgflare deployment. A successful Worker creation whose result was lost can also require adoption on retry. Saved D1 and R2 identifiers are reused.

## Remove a trial registry

Deleting the deployment directory leaves the Cloudflare resources running. To retire a disposable registry, stop any deployment workflows and compare the account, Worker name, D1 database ID, and R2 bucket name in `.pkgflare/wrangler.json` with the Cloudflare dashboard. The names below assume the default example configuration.

**Deleting the database and bucket destroys package metadata and archives.** Stop if any resource is shared or its ownership is unclear. [Back up](#backups-and-restoration) any data you need to keep.

Before deleting anything, remove trial dependencies from apps you plan to keep or migrate them to another registry. Update their lockfiles and verify a clean install without the trial registry. Lockfiles can still point to the old package URLs.

1. In Workers & Pages, select the trial Worker (`acme-registry`) and delete it to stop registry traffic.
2. In D1, select the trial database (`acme-registry-metadata`), verify its ID, and delete it.
3. In R2, select the trial bucket (`acme-registry-packages`). [Empty the bucket and then delete it](https://developers.cloudflare.com/r2/buckets/delete-buckets/).
4. Remove trial tokens from secret stores and the trial registry entries from project `.npmrc` files. Clear the trial variable in each shell (for example, `unset NPM_TOKEN` or `unset PKGFLARE_TOKEN`).
5. Once all three resources are gone, remove the retired deployment's `.pkgflare/` directory and commit the removal if tracked. A fresh deployment must not reuse deleted resource IDs or the old Worker ownership record.

## Rotate tokens

To rotate a token without interrupting existing clients:

1. Add a new Secret binding to the config while retaining the old binding, then deploy.
2. Register the new Secret and switch clients to it.
3. Remove the old binding from the config and deploy again.
4. Delete the old Cloudflare Secret.

Missing configured bindings do not disable other valid tokens. For urgent revocation, delete the compromised Secret through Cloudflare. Revocation cannot retract package bytes already downloaded by clients.

## Backups and restoration

pkgflare does not provide an automated backup or restore command. A recoverable registry needs the D1 metadata, every R2 object referenced by that metadata, the deployment configuration/state, and access to the token secret store. Back up D1 and R2 separately using Cloudflare or compatible storage tooling. D1 [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) covers database recovery, not R2 objects or Worker Secrets.

For a coordinated snapshot, pause publishing and tag changes, wait for in-flight writes to finish, export D1, and copy the R2 objects before resuming writes. Preserve object keys and bytes: the D1 version rows reference those exact keys. Store backups with access controls appropriate for private source packages.

Before reopening a restored registry, verify that every restored version's `tarball_key` exists in R2 and matches its stored size and integrity. Restore compatible runtime/configuration and Secrets, then check metadata and a cold-cache install. An older D1 snapshot can omit newer versions even if their objects remain in R2; confirm the intended recovery point. Do not treat successful database restoration alone as complete registry recovery.

Failed publishing may leave unreachable objects. Automatic orphan collection is not implemented. Do not apply age-based deletion to the whole bucket: old referenced tarballs remain valid indefinitely. Listing an object without a current D1 reference is also insufficient proof that it is safe to delete while publishing is active.

## Troubleshooting

A new `workers.dev` route may briefly return 404 after a successful upload. The CLI checks the new endpoint for up to 30 seconds. The check covers only the deploying machine. Other networks may briefly see 404. A warning preserves the successful exit code, so a CI job that immediately publishes should also verify availability from its own runner. If availability is unconfirmed, keep the saved state and check the endpoint from the publishing environment.

```sh
curl -I https://acme-registry.example.workers.dev/-/ping
```

Replace the hostname before running the command. An unauthenticated registry returns 401 with an `x-pkgflare-request-id` header. A 404 without this header may indicate that the route is still propagating. Check the registry URL and try the read again before publishing. After an ambiguous publish failure, check the version with `npm view` before retrying.

If a newly published version appears in metadata but the package manager reports no available versions, check the client's minimum release age policy.

| Symptom                 | What to check                                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| 401                     | The token variable referenced in `.npmrc` is set and the authentication hostname matches the registry URL  |
| 403                     | The Secret or OIDC token matches its configured permission, package, and workflow trust rules              |
| 409 on publish          | The version already exists; inspect it before deciding whether to publish a new version                    |
| 413                     | Publish metadata exceeds 1 MiB, or the encoded request exceeds Cloudflare's limit                          |
| 503                     | Check storage or GitHub JWKS availability; a publish result may be uncertain, so inspect the version first |
| Existing resource error | Restore saved state or verify ownership before explicit adoption                                           |
| Account mismatch        | Configuration, environment, and saved state select the same Cloudflare account                             |

Worker responses include `x-pkgflare-request-id`. Use that ID to correlate unexpected errors with Worker logs. Share the request ID and sanitized reproduction steps when reporting a problem; keep tokens and private package contents out of public issues. Cloudflare-generated responses may not include this header.

Large publishes consume CPU for parsing, Base64 decoding, and hashing, even though tarball memory use is bounded. Consult [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and measure representative package sizes on the intended plan. Request-body limits apply to the encoded JSON request, which is larger than the tarball.
