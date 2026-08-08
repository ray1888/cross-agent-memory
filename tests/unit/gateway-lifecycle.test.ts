import { describe, expect, test } from "bun:test";
import { retainVestigeReferenceUntilExit } from "../../src/gateway/lifecycle";

describe("gateway Vestige reference lifecycle", () => {
  test("retains the reference after startup and releases it only when the process exits", () => {
    let exitListener: (() => void) | undefined;
    const events: string[] = [];
    const release = retainVestigeReferenceUntilExit("project-a", {
      once: (_event, listener) => { exitListener = listener; },
    }, {
      acquire: (name) => { events.push(`acquire:${name}`); },
      release: (name) => { events.push(`release:${name}`); },
    });

    expect(events).toEqual(["acquire:project-a"]);
    exitListener?.();
    release();
    expect(events).toEqual(["acquire:project-a", "release:project-a"]);
  });
});
