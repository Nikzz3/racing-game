import { expect, it, vi } from "vitest";
import { loadEnv } from "vite";

it.each([
  [undefined, undefined, "8080"],
  ["8090", undefined, "8090"],
  ["8090", "8011", "8011"],
])("resolves dev port %s with override %s", async (port, override, want) => {
  vi.resetModules();
  vi.stubEnv("PORT", port);
  vi.stubEnv("VITE_SERVER_PORT", override);
  const env = vi.spyOn(process, "loadEnvFile").mockImplementation(() => {});
  try {
    await import("./vite.config");
    expect(loadEnv("development", false).VITE_SERVER_PORT ?? "8080").toBe(want);
  } finally {
    env.mockRestore();
    vi.unstubAllEnvs();
  }
});
