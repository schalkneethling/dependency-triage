// A local stand-in for the GitHub REST API. Each test passes a route table keyed by
// "METHOD /path"; the server records every request it receives so tests can check what
// was sent, including headers that must never carry a secret. A route that throws (for
// example, a failed assertion about the request) answers 500 and is kept in `errors`.

import { createServer } from "node:http";

export async function startStub(routes) {
  const requests = [];
  const errors = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const url = new URL(req.url, "http://stub.local");
      const key = `${req.method} ${url.pathname}`;
      requests.push({ method: req.method, path: url.pathname, query: url.search, headers: req.headers, body: raw });
      const route = routes[key];
      let reply;
      try {
        reply = typeof route === "function" ? route({ headers: req.headers, body: raw, query: url.searchParams }) : route;
      } catch (error) {
        errors.push(error);
        reply = { status: 500, body: { message: `Stub route ${key} threw: ${error.message}` } };
      }
      const { status, body, headers = {} } = reply ?? { status: 404, body: { message: `No stub route for ${key}` } };
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    errors,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
