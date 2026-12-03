import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { requireCheck } from "./isolated-process-support.mjs";

// Registry metadata comes from the candidate archive, never the installed old
// package. Only the @memorax scope is redirected; dependencies remain pinned.
export async function candidateRegistry(context, { tarball, expectedVersion }) {
  const bytes = await readFile(tarball);
  const { stdout } = await context.run("tar", ["-xOf", tarball, "package/package.json"]);
  const manifest = JSON.parse(stdout);
  requireCheck(manifest.name === "@memorax/memorax-code" && manifest.version === expectedVersion, "UPGRADE_CANDIDATE_INVALID");
  let url;
  const server = createServer((request, response) => {
    if (request.method !== "GET") return response.writeHead(405).end();
    if (request.url === "/candidate.tgz") return response.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
    if (["/@memorax%2fmemorax-code", "/@memorax/memorax-code"].includes(request.url?.toLowerCase())) {
      const version = { ...manifest, dist: { tarball: `${url}/candidate.tgz`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` } };
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: manifest.name,
        "dist-tags": { latest: manifest.version }, versions: { [manifest.version]: version } }));
    }
    response.writeHead(404).end();
  });
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  context.ports.add(server.address().port);
  url = `http://127.0.0.1:${server.address().port}`;
  const close = async () => {
    server.closeAllConnections();
    await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
  };
  try {
    await writeFile(context.env.npm_config_userconfig, `@memorax:registry=${url}\n`, { mode: 0o600 });
  } catch (error) {
    await close();
    throw error;
  }
  return async () => { await close(); await writeFile(context.env.npm_config_userconfig, ""); };
}
