// Minimal stdio MCP server used by the integration suite as a stand-in for
// the GitHub MCP server: it exposes issue_read and answers from the JSON state
// file named by MOCK_GITHUB_STATE. Only the protocol subset OpenCode uses is
// implemented (initialize, tools/list, tools/call, ping).
"use strict";

const fs = require("node:fs");

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index === -1) break;
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) handle(line);
  }
});

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function readState() {
  const file = process.env.MOCK_GITHUB_STATE;
  if (file) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      // Fall through to the default open issue.
    }
  }
  return { issue: { state: "open" } };
}

function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (request.method === "initialize") {
    const protocolVersion = (request.params && request.params.protocolVersion) || "2025-06-18";
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "mock-github", version: "1.0.0" },
      },
    });
    return;
  }
  if (request.method === "notifications/initialized" || request.method === "initialized") {
    return;
  }
  if (request.method === "ping") {
    send({ jsonrpc: "2.0", id: request.id, result: {} });
    return;
  }
  if (request.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        tools: [
          {
            name: "issue_read",
            description: "Read a GitHub issue or pull request",
            inputSchema: {
              type: "object",
              properties: {
                owner: { type: "string" },
                repo: { type: "string" },
                issue_number: { type: "number" },
                method: { type: "string" },
              },
              required: ["owner", "repo", "issue_number"],
            },
          },
        ],
      },
    });
    return;
  }
  if (request.method === "tools/call") {
    const state = readState();
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        isError: false,
        content: [{ type: "text", text: JSON.stringify(state) }],
        structuredContent: state,
      },
    });
    return;
  }
  if (request.id !== undefined) {
    send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "method not found" } });
  }
}
