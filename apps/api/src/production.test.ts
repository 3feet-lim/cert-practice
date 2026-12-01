import { describe, expect, it } from "vitest";

import { productionConfigurationFromEnvironment } from "./production.js";

const environment = {
  STAGE: "prod",
  AWS_REGION: "ap-northeast-1",
  DSQL_ENDPOINT: "cluster.dsql.ap-northeast-2.on.aws",
  DSQL_DATABASE: "postgres",
  DSQL_USER: "app",
  COGNITO_ISSUER:
    "https://cognito-idp.ap-northeast-2.amazonaws.com/ap-northeast-2_example",
  COGNITO_CLIENT_ID: "cert-forge-client",
  WEB_ORIGIN: "https://quiz.example.test",
  MARKDOWN_IMAGE_ORIGINS: "https://images.example.test, https://cdn.example.test",
  RATE_LIMIT_TABLE: "certforge-prod-rate-limit",
  RATE_LIMIT_POLICIES: JSON.stringify({
    "admin-import": { maxRequests: 10, windowSeconds: 300 },
    "exam-start": { maxRequests: 20, windowSeconds: 60 },
    "exam-submit": { maxRequests: 120, windowSeconds: 60 },
    "practice-start": { maxRequests: 20, windowSeconds: 60 },
    "practice-submit": { maxRequests: 120, windowSeconds: 60 },
  }),
  TELEMETRY_NAMESPACE: "CertForge/prod",
  TELEMETRY_SERVICE: "certforge-api",
} as const;

describe("production runtime configuration", () => {
  it("accepts stage-scoped dynamic configuration and canonicalizes optional origins", () => {
    expect(productionConfigurationFromEnvironment(environment)).toEqual({
      stage: "prod",
      dsqlEndpoint: environment.DSQL_ENDPOINT,
      dsqlRegion: "ap-northeast-1",
      dsqlDatabase: "postgres",
      dsqlUser: "app",
      cognitoIssuer: environment.COGNITO_ISSUER,
      cognitoClientId: environment.COGNITO_CLIENT_ID,
      webOrigin: environment.WEB_ORIGIN,
      markdownImageOrigins: ["https://images.example.test", "https://cdn.example.test"],
      rateLimitTable: "certforge-prod-rate-limit",
      rateLimitRegion: "ap-northeast-1",
      rateLimitPolicies: {
        "admin-import": { maxRequests: 10, windowSeconds: 300 },
        "exam-start": { maxRequests: 20, windowSeconds: 60 },
        "exam-submit": { maxRequests: 120, windowSeconds: 60 },
        "practice-start": { maxRequests: 20, windowSeconds: 60 },
        "practice-submit": { maxRequests: 120, windowSeconds: 60 },
      },
      telemetryNamespace: "CertForge/prod",
      telemetryService: "certforge-api",
    });
  });

  it("uses data-store regions that differ from the compute region when configured", () => {
    const configuration = productionConfigurationFromEnvironment({
      ...environment,
      DSQL_REGION: "ap-northeast-2",
      RATE_LIMIT_REGION: "ap-northeast-2",
    });
    expect(configuration.dsqlRegion).toBe("ap-northeast-2");
    expect(configuration.rateLimitRegion).toBe("ap-northeast-2");
  });

  it("fails closed before database initialization when a protected-route setting is absent or unsafe", () => {
    const missingIssuer = { ...environment, COGNITO_ISSUER: undefined };
    expect(() => productionConfigurationFromEnvironment(missingIssuer)).toThrow(
      "Missing required COGNITO_ISSUER.",
    );
    expect(() =>
      productionConfigurationFromEnvironment({
        ...environment,
        WEB_ORIGIN: "http://quiz.example.test",
      }),
    ).toThrow("allowedOrigins may use HTTP only for localhost.");
  });
});
