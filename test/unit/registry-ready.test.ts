import { afterEach, it, expect, vi } from "vitest";
import { checkNewRoute } from "../../src/cli/registry-ready.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const url = "https://registry.example.workers.dev";

it("waits for the registry after a route error or an unrelated authentication challenge", async () => {
  vi.useFakeTimers();
  const request = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("DNS"))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(
      new Response(null, { status: 401, headers: { "x-pkgflare-request-id": "id" } }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValue(
      new Response(null, { status: 401, headers: { "x-pkgflare-request-id": "new-id" } }),
    );
  vi.stubGlobal("fetch", request);
  const report = vi.fn();
  const ready = checkNewRoute(url, report);
  await vi.advanceTimersByTimeAsync(14000);
  await ready;
  expect(report).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(8);
  expect(request).toHaveBeenCalledWith(
    new URL("/-/ping", url),
    expect.objectContaining({ method: "HEAD", credentials: "omit", redirect: "manual" }),
  );
});
it("stops probing an unreachable route in thirty seconds", async () => {
  vi.useFakeTimers();
  const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", request);
  const report = vi.fn();
  const ready = checkNewRoute(url, report);
  await vi.advanceTimersByTimeAsync(30000);
  await ready;
  expect(report).toHaveBeenLastCalledWith(
    expect.stringContaining("HTTP 404 without a registry request ID"),
  );
  expect(request).toHaveBeenCalledTimes(15);
});

it("warns without probing if the CLI did not report a registry URL", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const report = vi.fn();
  await checkNewRoute(null, report);
  expect(request).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledWith(expect.stringContaining("no workers.dev URL"));
});
