# Serverless deployment

The API and the scheduled jobs are two Serverless Framework v4 services:

| Service             | Directory              | Region           | Owns                                                                                                                        |
| ------------------- | ---------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `certforge-web-api` | `infra/serverless-web` | `ap-northeast-1` | The Hono API as a Lambda Web Function, its CloudFront custom domain (`api-domain-name` SSM value), dashboard and API alarms |
| `certforge-api`     | `infra/serverless`     | `ap-northeast-2` | The `practiceRetention` EventBridge function, cleanup and budget alarms                                                     |

Lambda Web Functions are not yet available in Seoul, so the API runs in Tokyo while DSQL, DynamoDB, Cognito and the SSM contract stay in Seoul. The web service reads every SSM value from `${param:dataRegion}` and passes `DSQL_REGION` and `RATE_LIMIT_REGION` to the app. When Web Functions launch in Seoul, change the web service region and those two values.

Terraform owns DSQL/Cognito resources, the SSM contract, and the permanent execution role shared by both services.

## Request path

Browser → CloudFront (`api.<web domain>`) → Web Function endpoint (IAM auth, signed by CloudFront OAC) → Hono.

The endpoint accepts only requests that CloudFront signs, and CloudFront forwards the viewer's `Authorization` header. Hono verifies the Cognito ID token and applies CORS, approval, role, ownership, security-header and telemetry policies. `GET /v1/health` and `OPTIONS /v1/*` are served without loading the production graph. The rate limiter takes the client address from the CloudFront-appended `X-Forwarded-For` entry.

`practiceRetention` runs `rate(1 hour)` and calls only `LifecycleServices.cleanupPracticeResults()`. It cannot finalize expired exams.

## Deploy

From this directory, with AWS credentials for the dev account:

```bash
bash deploy.sh
```

It reads the Serverless access key from SSM, deploys the web service, then the jobs service. DSQL migrations run separately (`pnpm --filter @cert-forge/db run migrate:deploy`) before either deploy.

## Local run

```bash
pnpm api:local
pnpm api:local:health
```

`api:local` builds the API and starts the same Node server the Web Function runs, on `127.0.0.1:3000`, with `CERTFORGE_LOCAL_EMULATION=true` so only the public health app is served. Override the probe target with `CERTFORGE_LOCAL_API_ORIGIN`.

## Deployed smoke

```bash
pnpm infra:smoke
```

The command reads `/certforge/<stage>/api-origin` from SSM (`CERTFORGE_DEPLOYED_API_ORIGIN` overrides it) and probes `/v1/health`. Set `CERTFORGE_DEPLOYED_WEB_ORIGIN` to also check trusted and rejected CORS preflight.
