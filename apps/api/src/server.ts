import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { app, createApp } from "./app.js";
import type { ProductionComposition } from "./production.js";
import {
  createApiSecurityConfiguration,
  type ApiSecurityConfiguration,
} from "./security.js";

type DeploymentStage = "dev" | "prod";

function deploymentStage(value: string | undefined): DeploymentStage {
  if (value === "dev" || value === "prod") return value;
  throw new Error("STAGE must be dev or prod.");
}

function configuredOrigins(value: string | undefined): string[] {
  if (value === undefined || value === "") return [];
  return value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function deployedHealthSecurityConfiguration(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): ApiSecurityConfiguration {
  return createApiSecurityConfiguration({
    stage: deploymentStage(environment.STAGE),
    allowedOrigins: configuredOrigins(environment.WEB_ORIGIN),
    markdownImageOrigins: configuredOrigins(environment.MARKDOWN_IMAGE_ORIGINS),
    hstsEnabled: true,
  });
}

async function loadProductionComposition(): Promise<ProductionComposition> {
  const { productionComposition } = await import("./production.js");
  return productionComposition();
}

/**
 * Health and preflight are served without the production graph, so they answer
 * even when DSQL or migrations cannot initialize. Everything else is composed
 * lazily on first use and reused across concurrent requests.
 */
export function createServerApp(
  loadProduction: () => Promise<ProductionComposition> = loadProductionComposition,
): Hono {
  const health = createApp(undefined, deployedHealthSecurityConfiguration());
  const server = new Hono();
  server.get("/v1/health", (context) => health.fetch(context.req.raw));
  server.options("/v1/*", (context) => health.fetch(context.req.raw));
  server.all("*", async (context) => {
    const { app: production } = await loadProduction();
    return production.fetch(context.req.raw);
  });
  return server;
}

export function listenAddress(endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT): {
  hostname: string;
  port: number;
} {
  if (!endpoint) return { hostname: "127.0.0.1", port: 3000 };
  const separator = endpoint.lastIndexOf(":");
  return {
    hostname: endpoint.slice(0, separator),
    port: Number(endpoint.slice(separator + 1)),
  };
}

export function startServer(): void {
  const fetch =
    process.env.CERTFORGE_LOCAL_EMULATION === "true"
      ? app.fetch
      : createServerApp().fetch;
  const { hostname, port } = listenAddress();
  serve({ fetch, hostname, port }, () => {
    console.log(`certforge api listening on ${hostname}:${port}`);
  });
}
