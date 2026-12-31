function trustedBase(value: string | undefined): URL | undefined {
  if (!value || /[\s\\%@?#]/.test(value) || !value.startsWith("https://")) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password
      || !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/.test(url.pathname)
      || (url.href !== value && url.href !== value + "/")) return undefined;
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return url;
  } catch { return undefined; }
}

export function attributionEndpoint(env: NodeJS.ProcessEnv = process.env): URL | undefined {
  return trustedBase(env.MEMORAX_CODE_ATTRIBUTION_BASE_URL?.trim() || env.MEMORAX_CODE_ATTRIBUTION_ENDPOINT?.trim());
}

export function pairingBase(env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const base = trustedBase(env.MEMORAX_CODE_ATTRIBUTION_PAIR_URL?.trim());
  return base?.pathname === "/" ? undefined : base;
}

// Local pairing tickets must be independent of the instance secret. The CLI
// has no access to the vault. Reject bare key-shaped tickets there as well.
function resemblesCredential(token: string, credential?: string): boolean {
  const body = credential?.slice("at1_".length);
  const pending = [token];
  const seen = new Set<string>();
  while (pending.length) {
    const text = pending.pop()!;
    if (seen.has(text)) continue;
    seen.add(text);
    if (text.includes("at1_") || /6174315f/i.test(text)
      || /^[A-Za-z0-9_-]{43}$/.test(text)
      || body && (text.includes(body) || text.toLowerCase().includes(Buffer.from(body).toString("hex")))) return true;
    // Only decode strictly shorter printable candidates. This also covers
    // nested encodings, bounded by the maximum length of a single ticket.
    if (text.length < 43) continue;
    for (const encoding of ["base64url", "hex"] as const) {
      if (encoding === "hex" && !/^(?:[0-9a-f]{2})+$/i.test(text)) continue;
      const bytes = Buffer.from(text, encoding);
      const decoded = bytes.toString("latin1");
      if (decoded.length < text.length && /^[\x20-\x7e]+$/.test(decoded)) pending.push(decoded);
      if (body && (text.includes(Buffer.from(body).toString(encoding))
        || text.includes(Buffer.from(credential!).toString(encoding)))) return true;
    }
  }
  return false;
}

// A deployment must explicitly supply the account origin and confirmation prefix.
// Compare the original text so encoded delimiters or dot segments cannot normalize into an allowed URL.
export function pairingLink(value: unknown, credential?: string): string {
  const base = pairingBase();
  if (!base || typeof value !== "string" || !value.startsWith(base.href)) throw new Error("Invalid pairing session");
  const token = value.slice(base.href.length);
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) throw new Error("Invalid pairing session");
  if (base.href.includes("at1_") || resemblesCredential(token, credential)) throw new Error("Invalid pairing session");
  return value;
}
