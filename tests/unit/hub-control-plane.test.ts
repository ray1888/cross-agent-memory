import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HubControlPlane } from "../../src/hub/control-plane";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(): HubControlPlane {
  const root = mkdtempSync(join(tmpdir(), "cam-hub-test-"));
  roots.push(root);
  return new HubControlPlane(join(root, "hub.sqlite"));
}

async function account(control: HubControlPlane, username: string) {
  const invite = control.createInvite();
  const principal = await control.register({ inviteToken: invite.token, username, password: "correct-horse-battery-staple" });
  const session = await control.login(username, "correct-horse-battery-staple");
  return { principal, session };
}

describe("Hub control-plane isolation", () => {
  test("stores only hashes and binds PAT plus opaque Space to one owner", async () => {
    const control = fixture();
    const a = await account(control, "alice");
    const b = await account(control, "bobby");
    const client = control.createClient(a.principal.userId, { slug: "cursor", name: "Cursor" });
    const project = control.createProject(a.principal.userId, client.id, { slug: "cam", name: "Cross Agent Memory" });
    const space = control.createSpace(a.principal.userId, project.id);
    const patA = control.createPat(a.principal.userId, "laptop");
    const patB = control.createPat(b.principal.userId, "laptop");

    expect(control.resolveSpace(patA.token, space.spaceId).projectId).toBe(project.id);
    expect(control.resolveSpaceForUser(a.principal.userId, space.spaceId).projectId).toBe(project.id);
    expect(() => control.resolveSpaceForUser(b.principal.userId, space.spaceId)).toThrow();
    expect(() => control.resolveSpace(patB.token, space.spaceId)).toThrow();
    expect(space.spaceId).toMatch(/^[a-f0-9]{64}$/);
    expect(control.listAuditEvents().some((event) => JSON.stringify(event).includes(patA.token))).toBe(false);
    control.close();
  });

  test("PAT cannot authenticate as a control-plane session", async () => {
    const control = fixture();
    const a = await account(control, "carol");
    const pat = control.createPat(a.principal.userId, "agent");
    expect(() => control.authenticateSession(pat.token)).toThrow();
    expect(control.authenticateSession(a.session.token).userId).toBe(a.principal.userId);
    control.close();
  });
});
