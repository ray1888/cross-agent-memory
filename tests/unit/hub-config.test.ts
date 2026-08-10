import { describe, expect, test } from "bun:test";
import { loadHubConfig } from "../../src/hub/config";

describe("Hub configuration safety", () => {
  test("defaults to loopback", () => {
    const config = loadHubConfig({ CAM_HUB_DATA_ROOT: "/tmp/cam-hub-config-test" });
    expect(config.host).toBe("127.0.0.1");
    expect(config.publicUrl).toBe("http://127.0.0.1:8787");
    expect(config.backup).toEqual({ enabled: false, root: "/tmp/cam-hub-config-test/backups" });
  });

  test("requires an explicit public URL for non-loopback listening", () => {
    expect(() => loadHubConfig({ CAM_HUB_HOST: "0.0.0.0", CAM_HUB_DATA_ROOT: "/tmp/cam-hub-config-test" })).toThrow();
    expect(loadHubConfig({
      CAM_HUB_HOST: "0.0.0.0",
      CAM_HUB_PUBLIC_URL: "https://memory.example.test/",
      CAM_HUB_DATA_ROOT: "/tmp/cam-hub-config-test",
    }).publicUrl).toBe("https://memory.example.test");
    expect(loadHubConfig({
      CAM_HUB_HOST: "0.0.0.0",
      CAM_HUB_PUBLIC_URL: "http://192.168.50.10:8787/",
      CAM_HUB_DATA_ROOT: "/tmp/cam-hub-config-test",
    }).publicUrl).toBe("http://192.168.50.10:8787");
  });

  test("enables the daily Hub backup only through an explicit environment setting", () => {
    const config = loadHubConfig({
      CAM_HUB_DATA_ROOT: "/tmp/cam-hub-config-test",
      CAM_HUB_BACKUP_ENABLED: "true",
      CAM_HUB_BACKUP_ROOT: "/tmp/cam-hub-backup-test",
      CAM_HUB_BACKUP_INSTANCE_ID: "home-hub",
    });
    expect(config.backup).toEqual({ enabled: true, root: "/tmp/cam-hub-backup-test", instanceId: "home-hub" });
  });
});
