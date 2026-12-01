#!/usr/bin/env bash
set -euo pipefail

STAGE=${STAGE:-dev}
DATA_REGION=${DATA_REGION:-ap-northeast-2}
WEB_REGION=${WEB_REGION:-ap-northeast-1}
ACCESS_KEY_PARAM=${ACCESS_KEY_PARAM:-/certforge/${STAGE}/serverless-framework-access-key}

export SERVERLESS_ACCESS_KEY=$(aws ssm get-parameter \
  --name ${ACCESS_KEY_PARAM} --with-decryption \
  --region ${DATA_REGION} --query 'Parameter.Value' --output text)

cd "$(dirname "$0")"
(cd ../serverless-web && pnpm exec serverless deploy --stage ${STAGE} --region ${WEB_REGION})
pnpm exec serverless deploy --stage ${STAGE} --region ${DATA_REGION}
