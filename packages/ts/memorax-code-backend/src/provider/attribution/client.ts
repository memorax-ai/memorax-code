import { canonicalAttributionTime, isInstallId } from "../../../../memorax-code-adapter-common/src/attribution/state.mjs";

const REQUEST_TIMEOUT_MS = 10_000;
type AttributionRequest = { method: string; headers: Record<string, string>; body: string; signal: AbortSignal };

export class AttributionCredentialRejected extends Error {
  constructor() { super("Attribution credential rejected"); }
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validBody(path: string, body: unknown): boolean {
  if (path.endsWith("/v1/installations")) {
    return exact(body, ["install_id", "utm_source", "plugin_version"]) && isInstallId(body.install_id)
      && body.utm_source === "workbuddy" && typeof body.plugin_version === "string"
      && /^[0-9][a-zA-Z0-9.+-]{0,126}$/.test(body.plugin_version);
  }
  if (path.endsWith("/v1/installations/revoke") || path.endsWith("/v1/pairing-sessions")) {
    return exact(body, ["install_id"]) && isInstallId(body.install_id);
  }
  if (path.endsWith("/v1/events") && exact(body, ["events"]) && Array.isArray(body.events)) {
    const events: unknown[] = body.events;
    const installs = new Set<string>();
    return events.length > 0 && events.length <= 100 && events.every((event) =>
      exact(event, ["event_id", "event_name", "event_time", "install_id", "user_id"])
      && isInstallId(event.event_id) && isInstallId(event.install_id) && installs.add(event.install_id).size === 1
      && (event.event_name === "plugin_activated" || event.event_name === "plugin_used")
      && typeof event.event_time === "string" && event.event_time === canonicalAttributionTime(event.event_time) && event.user_id === null);
  }
  return false;
}

export async function postAttributionJson(fetchImpl: typeof fetch, url: URL, request: AttributionRequest): Promise<Record<string, unknown>> {
  let payload: unknown;
  try { payload = JSON.parse(request.body); } catch { throw new Error("Invalid attribution payload"); }
  if (url.protocol !== "https:" || url.username || url.password || /[?#%]/.test(url.href)
    || request.method !== "POST" || !exact(request.headers, ["authorization"])
    || !/^Bearer at1_[A-Za-z0-9_-]{43}$/.test(request.headers.authorization)
    || !validBody(url.pathname, payload)) throw new Error("Invalid attribution request");

  // Link cancellation explicitly for Node versions predating AbortSignal.any.
  request.signal.throwIfAborted();
  const controller = new AbortController();
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => {
      controller.abort();
      reject(new Error("Attribution request aborted"));
    };
  });
  const timeout = setTimeout(cancel, REQUEST_TIMEOUT_MS);
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    const response = await Promise.race([cancelled, fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: request.headers.authorization },
      body: JSON.stringify(payload), redirect: "error", signal: controller.signal,
    })]);
    controller.signal.throwIfAborted();
    if (response.status === 401) throw new AttributionCredentialRejected();
    if (!response.ok || response.redirected) throw new Error("Attribution request failed");
    const body: unknown = await Promise.race([cancelled, response.json()]);
    controller.signal.throwIfAborted();
    return body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  } finally {
    clearTimeout(timeout);
    request.signal.removeEventListener("abort", cancel);
  }
}
