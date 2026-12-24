import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

const root = resolve("apps/web/.output/public");
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
};
createServer(async (request, response) => {
  const path = resolve(
    root,
    `.${new URL(request.url, "http://localhost").pathname === "/" ? "/index.html" : new URL(request.url, "http://localhost").pathname}`,
  );
  if (!path.startsWith(root + sep)) {
    response.writeHead(403).end();
    return;
  }
  try {
    const content = await readFile(path);
    response
      .writeHead(200, {
        "content-type": types[extname(path)] || "application/octet-stream",
      })
      .end(content);
  } catch {
    const pathname = new URL(request.url, "http://localhost").pathname;
    if (pathname.startsWith("/api/") || extname(pathname)) {
      response.writeHead(404).end();
      return;
    }
    const fallback = await readFile(resolve(root, "index.html"));
    response.writeHead(200, { "content-type": "text/html" }).end(fallback);
  }
}).listen(4173, "127.0.0.1");
