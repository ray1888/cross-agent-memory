import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer, MEMORY_TOOL_NAMES } from "../../src/gateway/server";
import type { MemoryService } from "../../src/gateway/service";

describe("MCP surface", () => {
  test("exposes exactly the seven designed gateway tools", async () => {
    const expected = [
      "memory_recall",
      "memory_get",
      "memory_checkpoint",
      "memory_promote",
      "memory_feedback",
      "memory_forget",
      "memory_status",
    ];
    expect(JSON.stringify(MEMORY_TOOL_NAMES)).toBe(JSON.stringify(expected));
    expect(new Set(MEMORY_TOOL_NAMES).size).toBe(7);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = buildServer({} as MemoryService);
    const client = new Client({ name: "contract-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(expected);
    await client.close();
    await server.close();
  });

  test("omits local-only promotion from the hosted surface", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = buildServer({} as MemoryService, { hosted: true });
    const client = new Client({ name: "hosted-contract-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(MEMORY_TOOL_NAMES.filter((name) => name !== "memory_promote"));
    await client.close();
    await server.close();
  });
});
