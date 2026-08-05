import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimePermissionProblems } from "../../src/runtime/system";

describe("private-tree permission audit", () => {
  test("permits only model-cache symlinks that resolve inside the audited tree", () => {
    const root = mkdtempSync(join(tmpdir(), "cam-cache-"));
    const target = join(root, "objects", "model.bin");
    mkdirSync(join(root, "objects"), { mode: 0o700 });
    writeFileSync(target, "model", { mode: 0o600 });
    chmodSync(root, 0o700);
    chmodSync(join(root, "objects"), 0o700);
    chmodSync(target, 0o600);
    symlinkSync(target, join(root, "model-current"));

    expect(runtimePermissionProblems(root, true)).toEqual([]);
    expect(runtimePermissionProblems(root, false)).toContainEqual({
      path: join(root, "model-current"),
      expected: "not-a-symlink",
      actual: "symlink",
    });
  });

  test("rejects escaping and dangling symlinks even in model-cache mode", () => {
    const root = mkdtempSync(join(tmpdir(), "cam-cache-"));
    const outside = mkdtempSync(join(tmpdir(), "cam-outside-"));
    chmodSync(root, 0o700);
    chmodSync(outside, 0o700);
    symlinkSync(outside, join(root, "escape"));
    symlinkSync(join(root, "missing"), join(root, "dangling"));

    const problems = runtimePermissionProblems(root, true);
    expect(problems).toContainEqual({
      path: join(root, "escape"),
      expected: "contained-symlink",
      actual: `escapes to ${realpathSync(outside)}`,
    });
    expect(problems).toContainEqual({
      path: join(root, "dangling"),
      expected: "contained-symlink",
      actual: "dangling symlink",
    });
  });
});
