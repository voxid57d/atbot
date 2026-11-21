export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
// Mobile connections drop requests and Telegram's in-app browser reports that only as
// "Failed to fetch". Give each attempt a deadline and quietly try again before failing.
const ATTEMPT_TIMEOUT_MS = 15000;
const RETRY_DELAYS_MS = [400, 1200];
// Every failed attempt is remembered on this device and sent to the server once a
// request gets through again, so a stall can be traced to the network or the service.
export type FailureReport = {
  at: string;
  method: string;
  path: string;
  kind: "timeout" | "network" | "server";
  status?: number;
  ray?: string;
  attempt: number;
  ms: number;
  online?: boolean;
};
const REPORTS_KEY = "atbot.failed-requests";
const MAX_REPORTS = 50;
const REPORT_INTERVAL_MS = 30000;
const REPORT_TIMEOUT_MS = 10000;
let reports: FailureReport[] = loadReports(),
  lastReportAt = 0,
  reporting = false;
function loadReports(): FailureReport[] {
  try {
    const value: unknown = JSON.parse(
      window.localStorage.getItem(REPORTS_KEY) ?? "[]",
    );
    return Array.isArray(value) ? value.slice(-MAX_REPORTS) : [];
  } catch {
    return [];
  }
}
function saveReports() {
  try {
    window.localStorage.setItem(REPORTS_KEY, JSON.stringify(reports));
  } catch {
    // Storage can be blocked or full; the reports still live in memory for this visit.
  }
}
export function failureReports() {
  return reports;
}
export function clearFailureReports() {
  reports = [];
  lastReportAt = 0;
  saveReports();
}
function recordFailure(report: FailureReport) {
  reports = [...reports, report].slice(-MAX_REPORTS);
  saveReports();
}
async function sendFailureReports(launchData: string) {
  if (
    reporting ||
    !reports.length ||
    Date.now() - lastReportAt < REPORT_INTERVAL_MS
  )
    return;
  reporting = true;
  lastReportAt = Date.now();
  const batch = reports,
    request = new AbortController(),
    timer = setTimeout(() => request.abort(), REPORT_TIMEOUT_MS);
  try {
    const response = await fetch("/api/client-reports", {
      method: "POST",
      credentials: "same-origin",
      signal: request.signal,
      headers: {
        ...(launchData ? { "X-Telegram-Init-Data": launchData } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reports: batch }),
    });
    await response.body?.cancel().catch(() => {});
    // A rejected batch would be rejected again, so it is dropped as well.
    if (response.ok || response.status === 400) {
      reports = reports.filter((r) => !batch.includes(r));
      saveReports();
    }
  } catch {
    // Still offline: keep the reports for the next successful request.
  } finally {
    clearTimeout(timer);
    reporting = false;
  }
}
let localLaunchData = "";
export function setLocalLaunchData(value: string) {
  localLaunchData = value;
}
export function currentLaunchData() {
  return (
    window.Telegram?.WebApp.initData ||
    (import.meta.env.DEV ? localLaunchData : "")
  );
}
export async function api<T>(
  path: string,
  method = "GET",
  data?: unknown,
  key?: string,
  options?: { signal?: AbortSignal; cache?: RequestCache },
): Promise<T> {
  const launchData = currentLaunchData();
  // Reads repeat safely, keyed writes are replayed by the server, and a sign-in that
  // never arrived can be sent again. Other writes are never resent automatically.
  const repeatable =
    method === "GET" || Boolean(key) || path === "/auth/telegram";
  let response!: Response, value: unknown;
  for (let attempt = 0; ; attempt++) {
    const last = !repeatable || attempt >= RETRY_DELAYS_MS.length;
    const request = new AbortController(),
      cancel = () => request.abort(),
      timer = setTimeout(cancel, ATTEMPT_TIMEOUT_MS),
      started = Date.now();
    const failure = (
      kind: FailureReport["kind"],
      extra?: { status: number; ray?: string },
    ) =>
      recordFailure({
        at: new Date(started).toISOString(),
        method,
        path: path.split("?")[0].slice(0, 120),
        kind,
        ...extra,
        attempt: attempt + 1,
        ms: Date.now() - started,
        online:
          typeof navigator === "undefined" ? undefined : navigator.onLine,
      });
    if (options?.signal?.aborted) cancel();
    options?.signal?.addEventListener("abort", cancel);
    try {
      response = await fetch("/api" + path, {
        ...options,
        signal: request.signal,
        method,
        credentials: "same-origin",
        headers: {
          ...(launchData ? { "X-Telegram-Init-Data": launchData } : {}),
          ...(method === "GET"
            ? {}
            : {
                "Content-Type": "application/json",
                ...(key ? { "Idempotency-Key": key } : {}),
              }),
        },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      if (response.status >= 500)
        failure("server", {
          status: response.status,
          ray: response.headers?.get("CF-Ray")?.slice(0, 40) || undefined,
        });
      // A gateway hiccup or a transient database error is worth another attempt.
      if (!last && [502, 503, 504].includes(response.status)) {
        await response.body?.cancel().catch(() => {});
      } else {
        value = await response.json().catch((e: unknown) => {
          if (request.signal.aborted) throw e;
          return { error: "The service returned an invalid response." };
        });
        break;
      }
    } catch (e) {
      // The caller cancelled: report that as it is, without retrying.
      if (options?.signal?.aborted) throw e;
      failure(request.signal.aborted ? "timeout" : "network");
      if (last)
        throw new ApiError(
          repeatable
            ? "Connection problem. Check your internet and try again."
            : "Connection problem. Check whether the change was saved before trying again.",
          0,
        );
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", cancel);
    }
    await new Promise((resolve) =>
      setTimeout(resolve, RETRY_DELAYS_MS[attempt]),
    );
  }
  if (launchData !== currentLaunchData())
    throw new ApiError(
      "Your Telegram account changed. Reopen the Mini App to sign in.",
      401,
    );
  // The service answered, so the connection is back: deliver any earlier failures.
  if (response.status < 500) void sendFailureReports(launchData);
  if (!response.ok)
    throw new ApiError(
      typeof value === "object" && value !== null && "error" in value
        ? String(value.error)
        : "The request failed. Try again.",
      response.status,
    );
  if (method !== "GET") window.dispatchEvent(new Event("workspace-mutation"));
  return value as T;
}
