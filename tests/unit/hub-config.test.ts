import { describe, expect, test } from "bun:test";
import { loadHubConfig } from "../../src/hub/config";

describe("Hub configuration safety", () => {
  test("defaults to loopback", () => {
    const config = loadHubConfig({ CAM_HUB_DATA_ROOT: "/tmp/cam-hub-config-test" });
    expect(config.host).toBe("127.0.0.1");
    expect(config.publicUrl).toBe("http://127.0.0.1:8787");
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
});
