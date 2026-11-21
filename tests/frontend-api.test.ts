import { afterEach, describe, it, expect, vi } from "vitest";
import {
  api,
  setLocalLaunchData,
  failureReports,
  clearFailureReports,
} from "../frontend/api";
// Calls the application made, leaving out the delivery of failure reports.
const appCalls = (m: { mock: { calls: unknown[][] } }) =>
  m.mock.calls.filter((call) => call[0] !== "/api/client-reports");
afterEach(() => {
  setLocalLaunchData("");
  clearFailureReports();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("Dropped connections", () => {
  const dropped = () => Promise.reject(new TypeError("Failed to fetch"));
  const ok = () =>
    Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  it("retries a read that failed to reach the service", async () => {
    vi.stubGlobal("window", {});
    const fetchMock = vi.fn().mockImplementationOnce(dropped).mockImplementation(ok);
    vi.stubGlobal("fetch", fetchMock);
    await expect(api("/me")).resolves.toEqual({ ok: true });
    expect(appCalls(fetchMock)).toHaveLength(2);
  });
  it("retries a keyed write with the same idempotency key", async () => {
    vi.stubGlobal("window", { dispatchEvent: vi.fn() });
    const fetchMock = vi.fn().mockImplementationOnce(dropped).mockImplementation(ok);
    vi.stubGlobal("fetch", fetchMock);
    await api("/attendance/check-out", "POST", {}, "request-key-0001");
    expect(appCalls(fetchMock)).toHaveLength(2);
    expect(fetchMock.mock.calls[1][1].headers["Idempotency-Key"]).toBe(
      "request-key-0001",
    );
  });
  it("retries a temporarily unavailable service", async () => {
    vi.stubGlobal("window", {});
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() =>
        Promise.resolve(new Response("{}", { status: 503 })),
      )
      .mockImplementation(ok);
    vi.stubGlobal("fetch", fetchMock);
    await expect(api("/me")).resolves.toEqual({ ok: true });
  });
  it("never resends a write that has no idempotency key", async () => {
    vi.stubGlobal("window", {});
    const fetchMock = vi.fn().mockImplementation(dropped);
    vi.stubGlobal("fetch", fetchMock);
    await expect(api("/auth/logout", "POST", {})).rejects.toMatchObject({
      status: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("reports a clear message once every attempt has failed", async () => {
    vi.stubGlobal("window", {});
    const fetchMock = vi.fn().mockImplementation(dropped);
    vi.stubGlobal("fetch", fetchMock);
    await expect(api("/me")).rejects.toThrow(/Connection problem/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it("stops at once when the caller cancels", async () => {
    vi.stubGlobal("window", {});
    const caller = new AbortController();
    const fetchMock = vi.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          ),
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const pending = api("/tablet/qr", "GET", undefined, undefined, {
      signal: caller.signal,
    });
    caller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
describe("Failure reports", () => {
  const dropped = () => Promise.reject(new TypeError("Failed to fetch"));
  const ok = () =>
    Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  it("remembers each failed attempt and sends them once the service answers", async () => {
    vi.stubGlobal("window", {});
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(dropped)
      .mockImplementationOnce(() =>
        Promise.resolve(
          new Response("{}", { status: 503, headers: { "CF-Ray": "abc-WAW" } }),
        ),
      )
      .mockImplementation(ok);
    vi.stubGlobal("fetch", fetchMock);
    await api("/attendance/review?month=2026-11");
    const sent = fetchMock.mock.calls.find(
      (call) => call[0] === "/api/client-reports",
    );
    expect(sent).toBeDefined();
    const { reports } = JSON.parse(sent![1].body);
    expect(reports).toMatchObject([
      { kind: "network", method: "GET", path: "/attendance/review", attempt: 1 },
      { kind: "server", status: 503, ray: "abc-WAW", attempt: 2 },
    ]);
    await vi.waitFor(() => expect(failureReports()).toHaveLength(0));
  });
  it("keeps the reports while they cannot be delivered", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("fetch", vi.fn().mockImplementation(dropped));
    await expect(api("/me")).rejects.toThrow(/Connection problem/);
    expect(failureReports().map((r) => r.attempt)).toEqual([1, 2, 3]);
    const fetchMock = vi.fn((url: string) =>
      url === "/api/client-reports" ? dropped() : ok(),
    );
    vi.stubGlobal("fetch", fetchMock);
    await api("/me");
    await vi.waitFor(() =>
      expect(appCalls(fetchMock)).not.toHaveLength(fetchMock.mock.calls.length),
    );
    expect(failureReports()).toHaveLength(3);
  });
});
describe("Current Telegram account on API requests", () => {
  it("discards a previous account response if Telegram changes while it is in flight", async () => {
    const sdk = { initData: "owner-launch" };
    vi.stubGlobal("window", { Telegram: { WebApp: sdk } });
    let respond!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            respond = resolve;
          }),
      ),
    );
    const pending = api("/me");
    const rejected = expect(pending).rejects.toMatchObject({ status: 401 });
    sdk.initData = "employee-launch";
    respond(new Response(JSON.stringify({ user: { access: "super_admin" } })));
    await rejected;
  });
  it("sends the current SDK launch with reads and writes, including after account switching", async () => {
    const dispatchEvent = vi.fn();
    const sdk = { initData: "owner-signed-launch" },
      fetchMock = vi.fn(
        async (_url: string, _init: { headers: Record<string, string> }) =>
          new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    vi.stubGlobal("window", { Telegram: { WebApp: sdk }, dispatchEvent });
    vi.stubGlobal("fetch", fetchMock);
    await api("/me");
    sdk.initData = "employee-signed-launch";
    await api("/attendance/check-out", "POST", {}, "request-key");
    expect(fetchMock.mock.calls[0][1].headers["X-Telegram-Init-Data"]).toBe(
      "owner-signed-launch",
    );
    expect(fetchMock.mock.calls[1][1].headers["X-Telegram-Init-Data"]).toBe(
      "employee-signed-launch",
    );
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect(dispatchEvent.mock.calls[0][0].type).toBe("workspace-mutation");
  });
  it("does not use a development login as production identity", async () => {
    vi.stubEnv("DEV", false);
    vi.stubGlobal("window", {});
    setLocalLaunchData("local-signed-launch");
    const fetchMock = vi.fn(
      async (_url: string, _init: { headers: Record<string, string> }) =>
        new Response("{}"),
    );
    vi.stubGlobal("fetch", fetchMock);
    await api("/me");
    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty(
      "X-Telegram-Init-Data",
    );
  });
  it("prefers the active Telegram account over a previous local test login", async () => {
    vi.stubGlobal("window", {
      Telegram: { WebApp: { initData: "current-account" } },
    });
    setLocalLaunchData("old-local-account");
    const fetchMock = vi.fn(
      async (_url: string, _init: { headers: Record<string, string> }) =>
        new Response("{}"),
    );
    vi.stubGlobal("fetch", fetchMock);
    await api("/me");
    expect(fetchMock.mock.calls[0][1].headers["X-Telegram-Init-Data"]).toBe(
      "current-account",
    );
  });
});
