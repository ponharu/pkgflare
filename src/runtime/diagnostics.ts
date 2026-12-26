export function logRegistryError(requestId: string, operation: string, error: unknown): void {
  console.error(
    JSON.stringify({
      level: "error",
      requestId,
      operation,
      errorType: error instanceof Error ? error.name : typeof error,
    }),
  );
}

type DenialCategory = "verification" | "event" | "subject" | "grant";

const nextLogAt = new Map<DenialCategory, number>();

export function logGitHubOidcDenial(requestId: string, category: DenialCategory): void {
  const now = Date.now();
  if (now < (nextLogAt.get(category) ?? 0)) return;
  nextLogAt.set(category, now + 60_000);
  console.warn(
    JSON.stringify({ level: "warn", requestId, operation: "github_oidc_denied", category }),
  );
}
