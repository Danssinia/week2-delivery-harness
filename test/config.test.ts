import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

describe("config", () => {
  it("refuses to start without SIMHOURS_RELAY_KEY", () => {
    expect(() => loadConfig({ SIMHOURS_URL: "https://sim.example" })).toThrow(ConfigError);
    expect(() => loadConfig({ SIMHOURS_URL: "https://sim.example", SIMHOURS_RELAY_KEY: "  " })).toThrow(
      /SIMHOURS_RELAY_KEY/,
    );
  });

  it("refuses to start without SIMHOURS_URL", () => {
    expect(() => loadConfig({ SIMHOURS_RELAY_KEY: "swrelay.v1.test" })).toThrow(/SIMHOURS_URL/);
  });

  it("refuses a plain http host (the key is a bearer token)", () => {
    expect(() => loadConfig({ SIMHOURS_RELAY_KEY: "k", SIMHOURS_URL: "http://sim.example" })).toThrow(/https/);
  });

  it("builds the relay URL from the host", () => {
    const c = loadConfig({ SIMHOURS_RELAY_KEY: "swrelay.v1.test", SIMHOURS_URL: "https://sim.example/" });
    expect(c.relayUrl.href).toBe("https://sim.example/api/mcp/relay");
    expect(c.relayKey).toBe("swrelay.v1.test");
    expect(c.logDir).toBe("logs");
  });
});
