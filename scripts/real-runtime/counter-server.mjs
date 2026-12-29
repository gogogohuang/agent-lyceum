import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { check, main } from "./prepare.mjs";

export function httpCounter() {
  let count = 0;
  const server = createServer((req, res) => {
    if (req.url !== "/count" || !["GET", "POST"].includes(req.method)) {
      res.statusCode = 404;
      return res.end();
    }
    if (req.method === "POST") count++;
    res.end(JSON.stringify({ count }));
  });
  server.start = port => server.listen(port, "127.0.0.1");
  return server;
}

function stdio() {
  let count = 0;
  const tool = { name: "count", description: "Increment once", inputSchema: { type: "object", additionalProperties: false } };
  const lines = createInterface({ input: process.stdin });
  lines.on("line", line => {
    let request;
    try { request = JSON.parse(line); }
    catch {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }
    if (request?.jsonrpc !== "2.0" || request.id == null) return;
    const response = { jsonrpc: "2.0", id: request.id };
    switch (request.method) {
      case "initialize":
        response.result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "counter", version: "1.0.0" } };
        break;
      case "ping": response.result = {}; break;
      case "tools/list": response.result = { tools: [tool] }; break;
      case "tools/call":
        if (request.params?.name === "count") response.result = { content: [{ type: "text", text: String(++count) }] };
        else response.error = { code: -32602, message: "Unknown tool" };
        break;
      default: response.error = { code: -32601, message: "Unknown method" };
    }
    console.log(JSON.stringify(response));
  });
}

main(import.meta.url, (mode, port = "0", ...extra) => {
  check(!extra.length);
  if (mode === "stdio") return stdio();
  check(mode === "http" && /^\d{1,5}$/.test(port) && Number(port) <= 65535);
  const server = httpCounter();
  server.once("listening", () => console.log(JSON.stringify({ port: server.address().port })));
  server.start(Number(port));
});
