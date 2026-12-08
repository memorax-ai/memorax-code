import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { retryDownload } from "./download-retry.mjs";
import { NPM_CLIENTS } from "./ci-evidence.mjs";

// Freeze the actual npm archive before lifecycle installation. npm continues to
// verify dependencies; this comparison binds the client itself to the resolver.
export async function downloadNativeClient(client, version, destination, { integrity, shasum, fetchImpl = fetch } = {}) {
  const name = NPM_CLIENTS[client];
  if (!name || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("NATIVE_CLIENT_SOURCE_INVALID");
  return retryDownload("native-client", async () => {
    const metadataResponse = await fetchImpl(`https://registry.npmjs.org/${name.replace("/", "%2F")}/${version}`,
      { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!metadataResponse.ok) throw new Error("NATIVE_CLIENT_METADATA_FAILED");
    const metadata = await metadataResponse.json(), dist = metadata.dist;
    if (metadata.name !== name || metadata.version !== version || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(dist?.integrity ?? "")
      || !/^[a-f0-9]{40}$/.test(dist?.shasum ?? "") || (integrity && integrity !== dist.integrity) || (shasum && shasum !== dist.shasum)) {
      throw new Error("NATIVE_CLIENT_PROVENANCE_MISMATCH");
    }
    const url = new URL(dist.tarball);
    if (url.origin !== "https://registry.npmjs.org" || url.username || url.password || url.search || url.hash
      || !url.pathname.endsWith(`-${version}.tgz`)) throw new Error("NATIVE_CLIENT_SOURCE_INVALID");
    const response = await fetchImpl(url.href, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error("NATIVE_CLIENT_DOWNLOAD_FAILED");
    const chunks = []; let size = 0;
    for await (const chunk of response.body) { size += chunk.length; if (size > 600_000_000) throw new Error("NATIVE_CLIENT_SIZE_INVALID"); chunks.push(chunk); }
    const content = Buffer.concat(chunks);
    if (`sha512-${createHash("sha512").update(content).digest("base64")}` !== dist.integrity
      || createHash("sha1").update(content).digest("hex") !== dist.shasum) throw new Error("NATIVE_CLIENT_INTEGRITY_MISMATCH");
    await writeFile(destination, content, { mode: 0o600 });
    return destination;
  });
}
