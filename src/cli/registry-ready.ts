// A new workers.dev route can briefly return a Cloudflare 404 after upload.
export async function checkNewRoute(
  url: string | null,
  report: (message: string) => void,
): Promise<void> {
  if (!url) {
    report(
      "Deployment saved, but no workers.dev URL was detected. Verify the registry address before publishing.",
    );
    return;
  }
  const endpoint = new URL("/-/ping", url);
  report(`Checking ${endpoint.href} for up to 30 seconds...`);
  let last = "no response";
  const deadline = Date.now() + 30_000;
  let consecutive = 0;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    try {
      const response = await fetch(endpoint, {
        method: "HEAD",
        redirect: "manual",
        cache: "no-store",
        credentials: "omit",
        headers: { connection: "close" },
        signal: AbortSignal.timeout(Math.max(1, Math.min(remaining, 3000))),
      });
      const identified = Boolean(response.headers.get("x-pkgflare-request-id"));
      last = `HTTP ${response.status} ${identified ? "with" : "without"} a registry request ID`;
      consecutive = response.status === 401 && identified ? consecutive + 1 : 0;
      if (consecutive === 3) return;
    } catch {
      last = "no response";
      consecutive = 0;
      // DNS and TLS may still be propagating. Do not repeat the deployment.
    }
    await new Promise<void>((done) =>
      setTimeout(done, Math.max(0, Math.min(2000, deadline - Date.now()))),
    );
  }
  report(
    `Deployment saved, but registry availability is unconfirmed (${last}). Check ${endpoint.href} before publishing.`,
  );
}
