import { describe, expect, test } from "bun:test";
import { CamError } from "../../src/errors";
import { assertSafeMemory, scanText } from "../../src/policy/scanner";

describe("sensitive scanner", () => {
  test.each([
    "-----BEGIN PRIVATE KEY-----\nabc",
    ["OPENAI_API_KEY=", "sk-proj-", "abcdefghijklmnopqrstuvwxyz123456"].join(""),
    "password: correct-horse-battery-staple",
    "source: /tmp/.env.production",
    "tool output: the complete terminal transcript",
  ])("rejects %s", (value) => {
    expect(() => assertSafeMemory({ statement: value })).toThrow(CamError);
  });

  test("accepts an ordinary durable engineering statement", () => {
    expect(scanText("Use one physical database per project profile to enforce isolation.")).toEqual([]);
  });
});
