import type { IncomingMessage, ServerResponse } from "node:http";
import { authorized, readJson, statusCodeFromError } from "./request.js";
import { json } from "./json.js";
import { isLoopbackHost, type BackendState } from "../../app/state.js";
import type { createAttributionDelivery } from "../../attribution/delivery.js";
import { isProfileKey } from "../../../../memorax-code-adapter-common/src/attribution/state.mjs";

export async function handleAttributionRequest(state: BackendState, url: URL, req: IncomingMessage, res: ServerResponse, delivery: ReturnType<typeof createAttributionDelivery>): Promise<boolean> {
  const pairing = url.pathname === "/attribution/pair";
  if (req.method !== "POST" || (!pairing && url.pathname !== "/attribution/drain")) return false;
  const remote = req.socket.remoteAddress?.replace(/^::ffff:/, "") ?? "";
  if (!state.authToken || !isLoopbackHost(remote) || url.search || url.hash || !authorized(state, req, url)) {
    json(res, 401, { ok: false, error: "unauthorized" });
    return true;
  }
  res.setHeader("cache-control", "no-store");
  try {
    const body = await readJson(req, 4096);
    if (!isRecord(body) || body.version !== 1 || Object.keys(body).length !== (pairing ? 3 : 1)) {
      json(res, 400, { ok: false, error: "invalid attribution command" });
    } else if (pairing) {
      if (!isProfileKey(body.profile_key) || !isProfileKey(body.expected)) {
        json(res, 400, { ok: false, error: "invalid pairing context" });
      } else {
        try {
          const authorizationUrl = await delivery.pair(body.profile_key, body.expected);
          json(res, 200, { ok: true, authorization_url: authorizationUrl });
        } catch {
          json(res, 409, { ok: false, error: "WorkBuddy pairing unavailable" });
        }
      }
    } else if (req.headers.prefer === "respond-async") {
      // The source has already persisted its event. A wake accepts work,
      // not custody of any event. Only a completed scan may acknowledge IDs.
      json(res, 202, { ok: true, accepted_event_ids: [] });
      void delivery.drain();
    } else {
      const transferred = await delivery.scan();
      json(res, 200, { ok: true, accepted_event_ids: transferred.eventIds });
      void delivery.drain(true);
    }
  } catch (error) {
    const code = statusCodeFromError(error);
    const status = [400, 413, 415].includes(code) ? code : 503;
    json(res, status, { ok: false, error: status === 503 ? "attribution unavailable" : "invalid attribution request" });
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
