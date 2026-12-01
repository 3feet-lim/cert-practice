import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const allowedStages = new Set(["dev", "prod"]);
const manifestSchemaVersion = 2;
const dataRegion = "ap-northeast-2";
const webApiRegion = "ap-northeast-1";

function usage() {
  return [
    "Usage:",
    "  node scripts/release-automation.mjs release --stage <dev|prod> --catalog-file <path>",
    "  node scripts/release-automation.mjs rollback --stage <dev|prod> --release-id <id> --catalog-file <path> --confirm-rollback",
    "",
    "Required environment for release/catalog operations:",
    "  CERTFORGE_ADMIN_TOKEN (approved administrator Cognito ID token)",
    "  CERTFORGE_API_ORIGIN (optional HTTPS API origin; read from SSM api-origin when omitted)",
    "  SERVERLESS_ACCESS_KEY (Serverless v4 CLI credential)",
  ].join("\n");
}

function fail(message) {
  throw new Error(`${message}\n\n${usage()}`);
}

function parseArguments(argv) {
  const [action, ...rest] = argv;
  if (action !== "release" && action !== "rollback")
    fail("Action must be release or rollback.");
  const options = new Map();
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (!argument.startsWith("--")) fail(`Unexpected argument: ${argument}`);
    const key = argument.slice(2);
    if (key === "confirm-rollback") {
      options.set(key, true);
      continue;
    }
    const value = rest[index + 1];
    if (!value || value.startsWith("--")) fail(`Missing value for --${key}.`);
    if (options.has(key)) fail(`Duplicate option --${key}.`);
    options.set(key, value);
    index += 1;
  }
  const known = new Set(["stage", "catalog-file", "release-id", "confirm-rollback"]);
  for (const key of options.keys())
    if (!known.has(key)) fail(`Unknown option --${key}.`);
  const stage = options.get("stage");
  if (typeof stage !== "string" || !allowedStages.has(stage))
    fail("--stage must be dev or prod.");
  const catalogFile = options.get("catalog-file");
  if (typeof catalogFile !== "string") fail("--catalog-file is required.");
  if (action === "rollback") {
    if (options.get("confirm-rollback") !== true)
      fail("Rollback requires explicit --confirm-rollback.");
    const releaseId = options.get("release-id");
    if (typeof releaseId !== "string" || !isReleaseId(releaseId))
      fail("Rollback requires a valid --release-id.");
  }
  return { action, stage, catalogFile, releaseId: options.get("release-id") };
}

function isReleaseId(value) {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{7,127}$/.test(value);
}

function releaseId() {
  const commit = (process.env.GITHUB_SHA ?? "local").slice(0, 12);
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${commit}-${randomUUID().slice(0, 8)}`;
}

function requiredEnvironment(name) {
  const value = process.env[name];
  if (!value || value.trim() !== value) throw new Error(`Missing required ${name}.`);
  return value;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
    stdio: "pipe",
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} exited with ${result.status ?? "an error"}.`,
    );
  return result.stdout;
}

function aws(args, options) {
  return run("aws", [...args, "--no-cli-pager"], options);
}

function awsJson(args, options) {
  const output = aws([...args, "--output", "json"], options);
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new Error(
      `AWS command did not return JSON: ${error instanceof Error ? error.message : error}`,
    );
  }
}

function httpsOrigin(value, name) {
  const parsed = new URL(value);
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== value ||
    parsed.pathname !== "/"
  )
    throw new Error(`${name} must be an HTTPS origin without a path.`);
  return parsed.origin;
}

function ssmParameter(stage, name) {
  return aws([
    "ssm",
    "get-parameter",
    "--name",
    `/certforge/${stage}/${name}`,
    "--query",
    "Parameter.Value",
    "--output",
    "text",
  ]).trim();
}

function webFunctionName(stage) {
  return `certforge-${stage}-api-web`;
}

function apiOrigin(stage) {
  return httpsOrigin(
    process.env.CERTFORGE_API_ORIGIN ?? ssmParameter(stage, "api-origin"),
    "API origin",
  );
}

function webFunctionEndpoint(stage) {
  const response = awsJson([
    "lambda-web",
    "list-web-function-endpoints",
    "--function-name",
    webFunctionName(stage),
    "--region",
    webApiRegion,
  ]);
  const [endpoint, ...others] = response.endpoints ?? [];
  if (!endpoint?.endpointName || others.length > 0)
    throw new Error(`Expected exactly one endpoint on ${webFunctionName(stage)}.`);
  return endpoint;
}

function servingRevision(stage) {
  try {
    const weights = webFunctionEndpoint(stage).revisionWeights ?? [];
    return weights.find((entry) => entry.weight === 100)?.revisionId ?? null;
  } catch (error) {
    if (String(error).includes("ResourceNotFoundException")) return null;
    throw error;
  }
}

function updateEndpoint(stage, routing) {
  const { endpointName } = webFunctionEndpoint(stage);
  const target = [
    "--function-name",
    webFunctionName(stage),
    "--endpoint-name",
    endpointName,
    "--region",
    webApiRegion,
  ];
  aws(["lambda-web", "update-web-function-endpoint", ...target, ...routing]);
  aws(["lambda-web", "wait", "web-function-endpoint-updated", ...target]);
}

function followLatestRevision(stage) {
  if (webFunctionEndpoint(stage).autoDeploymentMode !== "LatestRevision")
    updateEndpoint(stage, ["--auto-deployment-mode", "LatestRevision"]);
}

function pinRevision(stage, revisionId) {
  updateEndpoint(stage, [
    "--auto-deployment-mode",
    "Disabled",
    "--revision-weights",
    JSON.stringify([{ revisionId, weight: 100 }]),
  ]);
}

async function listFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function cacheControl(key) {
  if (key.endsWith(".html")) return "no-cache, no-store, must-revalidate";
  // Only hashed build output is immutable; unhashed public/ files must stay refreshable.
  return key.startsWith("assets/")
    ? "public, max-age=31536000, immutable"
    : "public, max-age=3600";
}

function latestObjectVersion(bucket, key, region) {
  const response = awsJson([
    "s3api",
    "list-object-versions",
    "--bucket",
    bucket,
    "--prefix",
    key,
    "--region",
    region,
  ]);
  return (
    (response.Versions ?? []).find((version) => version.Key === key && version.IsLatest)
      ?.VersionId ?? null
  );
}

async function deployWebAssets({ bucket, region, id }) {
  const dist = join(root, "apps/web/dist");
  const files = await listFiles(dist);
  if (files.length === 0)
    throw new Error("apps/web/dist is empty; web build did not produce assets.");
  const previousVersions = {};
  for (const source of files) {
    const key = relative(dist, source).replaceAll("\\", "/");
    previousVersions[key] = latestObjectVersion(bucket, key, region);
    aws([
      "s3",
      "cp",
      source,
      `s3://${bucket}/releases/${id}/web/${key}`,
      "--cache-control",
      cacheControl(key),
      "--region",
      region,
    ]);
    aws([
      "s3",
      "cp",
      source,
      `s3://${bucket}/${key}`,
      "--cache-control",
      cacheControl(key),
      "--region",
      region,
    ]);
  }
  return previousVersions;
}

function invalidateWeb(distributionId, region) {
  aws([
    "cloudfront",
    "create-invalidation",
    "--distribution-id",
    distributionId,
    "--paths",
    "/",
    "/index.html",
    "/assets/*",
    "--region",
    region,
  ]);
}

async function catalogCommit(apiOrigin, catalogFile) {
  const adminToken = requiredEnvironment("CERTFORGE_ADMIN_TOKEN");
  const content = await readFile(catalogFile, "utf8");
  const request = async (path, payload) => {
    const response = await fetch(`${apiOrigin}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Catalog ${path} returned ${response.status}.`);
    return response.json();
  };
  const dryRun = await request("/v1/admin/imports/dry-run", { content });
  const data = dryRun?.data;
  if (!data?.valid || !data.validationId || !data.commitToken)
    throw new Error("Catalog dry-run failed; refusing catalog activation.");
  const commit = await request("/v1/admin/imports/commit", {
    content,
    validationId: data.validationId,
    commitToken: data.commitToken,
  });
  if (!commit?.data?.certificationId)
    throw new Error("Catalog commit did not return a certification ID.");
  return {
    certificationId: commit.data.certificationId,
    validationId: data.validationId,
  };
}

async function writeManifest(bucket, region, id, manifest) {
  const directory = await mkdtemp(join(tmpdir(), "certforge-release-"));
  const file = join(directory, "release-manifest.json");
  try {
    await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    aws([
      "s3",
      "cp",
      file,
      `s3://${bucket}/releases/${id}/release-manifest.json`,
      "--cache-control",
      "no-store",
      "--region",
      region,
    ]);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

async function readManifest(bucket, region, id) {
  const directory = await mkdtemp(join(tmpdir(), "certforge-rollback-"));
  const file = join(directory, "release-manifest.json");
  try {
    aws([
      "s3",
      "cp",
      `s3://${bucket}/releases/${id}/release-manifest.json`,
      file,
      "--region",
      region,
    ]);
    const manifest = JSON.parse(await readFile(file, "utf8"));
    if (
      manifest.schemaVersion !== manifestSchemaVersion ||
      manifest.stage === undefined
    )
      throw new Error("Release manifest has an unsupported shape.");
    return manifest;
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

function restoreWebAssets(bucket, region, previousVersions) {
  for (const [key, versionId] of Object.entries(previousVersions)) {
    if (!versionId) {
      aws([
        "s3api",
        "delete-object",
        "--bucket",
        bucket,
        "--key",
        key,
        "--region",
        region,
      ]);
      continue;
    }
    aws([
      "s3api",
      "copy-object",
      "--bucket",
      bucket,
      "--key",
      key,
      "--copy-source",
      `${bucket}/${encodeURIComponent(key)}?versionId=${encodeURIComponent(versionId)}`,
      "--metadata-directive",
      "COPY",
      "--region",
      region,
    ]);
  }
}

function runDeployedSmoke(apiOrigin, webOrigin) {
  run("node", ["scripts/deployed-infrastructure-smoke.mjs"], {
    env: {
      CERTFORGE_DEPLOYED_API_ORIGIN: apiOrigin,
      CERTFORGE_DEPLOYED_WEB_ORIGIN: webOrigin,
    },
  });
}

function runMigrations(endpoint, region) {
  run("pnpm", ["--filter", "@cert-forge/db", "run", "migrate:deploy"], {
    env: { DSQL_ENDPOINT: endpoint, AWS_REGION: region },
  });
}

function deployServerless(directory, stage, region) {
  run("pnpm", [
    "--dir",
    directory,
    "exec",
    "serverless",
    "deploy",
    "--stage",
    stage,
    "--region",
    region,
  ]);
}

async function release(options) {
  requiredEnvironment("SERVERLESS_ACCESS_KEY");
  const region = dataRegion;
  const id = releaseId();
  const [endpoint, bucket, distributionId, webOrigin] = [
    ssmParameter(options.stage, "dsql-endpoint"),
    ssmParameter(options.stage, "web-bucket-name"),
    ssmParameter(options.stage, "cloudfront-distribution-id"),
    httpsOrigin(ssmParameter(options.stage, "web-origin"), "web-origin SSM parameter"),
  ];
  const api = apiOrigin(options.stage);

  // Expand-only migrations run before new code; this command never executes down migrations.
  runMigrations(endpoint, region);
  run("pnpm", ["build"], {
    env: {
      VITE_CERTFORGE_RUNTIME_MODE: "http",
      VITE_CERTFORGE_API_BASE_URL: api,
      VITE_CERTFORGE_COGNITO_HOSTED_UI_BASE_URL: ssmParameter(
        options.stage,
        "cognito-hosted-ui-base-url",
      ),
      VITE_CERTFORGE_COGNITO_CLIENT_ID: ssmParameter(
        options.stage,
        "cognito-client-id",
      ),
      VITE_CERTFORGE_AUTH_REDIRECT_PATH: "/auth/callback",
      VITE_CERTFORGE_AUTH_LOGOUT_PATH: "/login",
    },
  });
  run("node", ["scripts/verify-web-bundle.mjs"]);
  const previousRevisionId = servingRevision(options.stage);
  deployServerless("infra/serverless-web", options.stage, webApiRegion);
  followLatestRevision(options.stage);
  const revisionId = servingRevision(options.stage);
  runDeployedSmoke(api, webOrigin);
  const webPreviousVersions = await deployWebAssets({ bucket, region, id });
  invalidateWeb(distributionId, region);
  deployServerless("infra/serverless", options.stage, region);
  const catalog = await catalogCommit(api, options.catalogFile);
  runDeployedSmoke(api, webOrigin);
  const manifest = {
    schemaVersion: manifestSchemaVersion,
    id,
    stage: options.stage,
    createdAt: new Date().toISOString(),
    webFunction: {
      functionName: webFunctionName(options.stage),
      revisionId,
      previousRevisionId,
    },
    web: { bucket, distributionId, previousVersions: webPreviousVersions },
    catalog,
  };
  await writeManifest(bucket, region, id, manifest);
  process.stdout.write(
    `Release ${id} completed. Roll back with this release ID if required.\n`,
  );
}

async function rollback(options) {
  const region = dataRegion;
  const bucket = ssmParameter(options.stage, "web-bucket-name");
  const manifest = await readManifest(bucket, region, options.releaseId);
  if (manifest.stage !== options.stage)
    throw new Error("Release manifest stage does not match rollback stage.");
  if (!manifest.webFunction?.previousRevisionId)
    throw new Error("This release has no earlier Web Function revision to restore.");
  const distributionId = ssmParameter(options.stage, "cloudfront-distribution-id");
  const webOrigin = httpsOrigin(
    ssmParameter(options.stage, "web-origin"),
    "web-origin SSM parameter",
  );
  const api = apiOrigin(options.stage);
  // The endpoint stays pinned until the next release switches it back to LatestRevision.
  pinRevision(options.stage, manifest.webFunction.previousRevisionId);
  restoreWebAssets(bucket, region, manifest.web.previousVersions);
  invalidateWeb(distributionId, region);
  // Catalog rollback is a new validated revision; immutable Attempts and snapshots are never edited.
  await catalogCommit(api, options.catalogFile);
  runDeployedSmoke(api, webOrigin);
  process.stdout.write(`Rollback of release ${options.releaseId} completed.\n`);
}

const options = parseArguments(process.argv.slice(2));
if (options.action === "release") await release(options);
else await rollback(options);
