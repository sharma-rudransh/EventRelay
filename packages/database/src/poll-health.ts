import { createServer } from "node:http";

// Container-local: each replica answers from its own completed poll loop.
export function pollHealthcheck(healthy: () => boolean) {
  return createServer((req, res) => {
    res.writeHead(req.url === "/health" ? (healthy() ? 200 : 503) : 404).end();
  }).listen(4001, "127.0.0.1");
}
