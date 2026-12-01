import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import { listenAddress } from "./server.js";

const deploymentEnvironment = {
  STAGE: "dev",
  WEB_ORIGIN: "https://quiz.dev.example.test",
  MARKDOWN_IMAGE_ORIGINS: "https://images.dev.example.test",
} as const;

function setDeploymentEnvironment() {
  for (const [name, value] of Object.entries(deploymentEnvironment))
    vi.stubEnv(name, value);
}

function failingProduction(): Promise<never> {
  return Promise.reject(new Error("production composition must not load"));
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

describe("web function server routing", () => {
  it("serves health with deployed security without loading production composition", async () => {
    setDeploymentEnvironment();
    const { createServerApp } = await import("./server.js");
    const response = await createServerApp(failingProduction).request("/v1/health", {
      headers: { origin: deploymentEnvironment.WEB_ORIGIN },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { status: "ok", service: "cert-forge-api" },
    });
    expect(response.headers.get("access-control-allow-origin")).toBe(
      deploymentEnvironment.WEB_ORIGIN,
    );
    expect(response.headers.get("strict-transport-security")).toContain("max-age=");
    expect(response.headers.get("content-security-policy")).toContain(
      "https://images.dev.example.test",
    );
  });

  it("serves CORS preflight without loading production composition", async () => {
    setDeploymentEnvironment();
    const { createServerApp } = await import("./server.js");
    const response = await createServerApp(failingProduction).request("/v1/catalog", {
      method: "OPTIONS",
      headers: {
        origin: deploymentEnvironment.WEB_ORIGIN,
        "access-control-request-method": "GET",
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      deploymentEnvironment.WEB_ORIGIN,
    );
  });

  it("delegates other requests to the production composition", async () => {
    setDeploymentEnvironment();
    const productionApp = new Hono();
    productionApp.get("/v1/catalog", (context) => context.json({ delegated: true }));
    const loadProduction = vi.fn().mockResolvedValue({
      app: productionApp,
      cleanupExpiredPracticeResults: async () => 0,
    });
    const { createServerApp } = await import("./server.js");
    const response = await createServerApp(loadProduction).request("/v1/catalog");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ delegated: true });
    expect(loadProduction).toHaveBeenCalledTimes(1);
  });

  it("listens on the address Lambda provides and falls back to loopback locally", () => {
    expect(listenAddress("127.0.0.1:8080")).toEqual({
      hostname: "127.0.0.1",
      port: 8080,
    });
    expect(listenAddress(undefined)).toEqual({ hostname: "127.0.0.1", port: 3000 });
  });
});
