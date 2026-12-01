# The Serverless stack publishes the deployment bucket name. Reading that output
# prevents this role from gaining access to another account's bucket. The stack
# is created by the first Serverless deploy, which runs after this Terraform root,
# so the lookup is conditional: absent on the bootstrap apply, present afterwards.
data "aws_cloudformation_stack" "serverless_dev" {
  count = var.serverless_stack_exists ? 1 : 0
  name  = "${var.service_name}-api-dev"
}

locals {
  github_actions_dev_deploy_role_name     = "${var.service_name}-dev-github-actions-deploy"
  github_actions_dev_stack_name           = "${var.service_name}-api-dev"
  github_actions_dev_stack_arn            = "arn:${data.aws_partition.current.partition}:cloudformation:${var.aws_region}:${data.aws_caller_identity.current.account_id}:stack/${local.github_actions_dev_stack_name}/*"
  github_actions_dev_change_set_arn       = "arn:${data.aws_partition.current.partition}:cloudformation:${var.aws_region}:${data.aws_caller_identity.current.account_id}:changeSet/*/*"
  github_actions_dev_function_arn         = "arn:${data.aws_partition.current.partition}:lambda:${var.aws_region}:${data.aws_caller_identity.current.account_id}:function:${var.service_name}-dev-*"
  github_actions_dev_log_group_arn        = "arn:${data.aws_partition.current.partition}:logs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/lambda/${var.service_name}-dev-*"
  github_actions_dev_event_rule_arn       = "arn:${data.aws_partition.current.partition}:events:${var.aws_region}:${data.aws_caller_identity.current.account_id}:rule/${var.service_name}-dev-*"
  github_actions_dev_bucket_name          = var.serverless_stack_exists ? data.aws_cloudformation_stack.serverless_dev[0].outputs["ServerlessDeploymentBucketName"] : "serverless-framework-deployments-${var.aws_region}-placeholder"
  github_actions_dev_bucket_arn           = "arn:${data.aws_partition.current.partition}:s3:::${local.github_actions_dev_bucket_name}"
  github_actions_dev_framework_bucket_arn = "arn:${data.aws_partition.current.partition}:s3:::serverless-framework-deployments-${var.aws_region}-*"

  github_actions_dev_web_stack_name           = "${var.service_name}-web-api-dev"
  github_actions_dev_web_stack_arn            = "arn:${data.aws_partition.current.partition}:cloudformation:${var.web_api_region}:${data.aws_caller_identity.current.account_id}:stack/${local.github_actions_dev_web_stack_name}/*"
  github_actions_dev_web_change_set_arn       = "arn:${data.aws_partition.current.partition}:cloudformation:${var.web_api_region}:${data.aws_caller_identity.current.account_id}:changeSet/*/*"
  github_actions_dev_web_function_arn         = "arn:${data.aws_partition.current.partition}:lambda:${var.web_api_region}:${data.aws_caller_identity.current.account_id}:web-function/${var.service_name}-dev-*"
  github_actions_dev_web_log_group_arn        = "arn:${data.aws_partition.current.partition}:logs:${var.web_api_region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/lambda/web/${var.service_name}-dev-*"
  github_actions_dev_web_framework_bucket_arn = "arn:${data.aws_partition.current.partition}:s3:::serverless-framework-deployments-${var.web_api_region}-*"
  github_actions_dev_deploy_regions           = [var.aws_region, var.web_api_region]
}

resource "aws_iam_openid_connect_provider" "github_actions" {
  url             = "https://token.actions.githubusercontent.com"
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = ["6938fd4d98bab03faadb97b34396831e3780aea1"]

  tags = merge(var.tags, {
    Name = "github-actions"
  })
}

data "aws_iam_policy_document" "github_actions_dev_deploy_assume_role" {
  statement {
    sid     = "GitHubActionsRepositoryWide"
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github_actions.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringLike"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:3feet-lim@139703302/cert-practice@1354159331:*"]
    }
  }
}

resource "aws_iam_role" "github_actions_dev_deploy" {
  name               = local.github_actions_dev_deploy_role_name
  description        = "GitHub Actions OIDC deployment role for the ${local.github_actions_dev_stack_name} stack"
  assume_role_policy = data.aws_iam_policy_document.github_actions_dev_deploy_assume_role.json

  tags = merge(var.tags, {
    Name  = local.github_actions_dev_deploy_role_name
    Stage = "dev"
  })
}

data "aws_iam_policy_document" "github_actions_dev_deploy" {
  # The main-push workflow uses the DB migration CLI before Lambda deployment.
  # It must connect as the DSQL admin user, but only to the Terraform-owned dev cluster.
  statement {
    sid       = "ConnectToDevDsqlAsMigrationAdmin"
    actions   = ["dsql:DbConnectAdmin"]
    resources = [module.dsql.cluster_arn]
  }

  statement {
    sid = "DeployDevServerlessStack"
    actions = [
      "cloudformation:CreateChangeSet",
      "cloudformation:CreateStack",
      "cloudformation:DeleteChangeSet",
      "cloudformation:DescribeChangeSet",
      "cloudformation:DescribeStackEvents",
      "cloudformation:DescribeStackResource",
      "cloudformation:DescribeStackResources",
      "cloudformation:DescribeStacks",
      "cloudformation:ExecuteChangeSet",
      "cloudformation:GetTemplate",
      "cloudformation:ListStackResources",
      "cloudformation:UpdateStack",
    ]
    resources = [
      local.github_actions_dev_stack_arn,
      local.github_actions_dev_change_set_arn,
      local.github_actions_dev_web_stack_arn,
      local.github_actions_dev_web_change_set_arn,
    ]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = local.github_actions_dev_deploy_regions
    }
  }

  # ValidateTemplate has no resource-level IAM model. Its requested region is
  # nevertheless fixed to the dev deployment regions.
  statement {
    sid       = "ValidateDevServerlessTemplate"
    actions   = ["cloudformation:ValidateTemplate"]
    resources = ["*"]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = local.github_actions_dev_deploy_regions
    }
  }

  statement {
    sid = "UploadDevServerlessArtifacts"
    actions = [
      "s3:AbortMultipartUpload",
      "s3:GetBucketLocation",
      "s3:DeleteObject",
      "s3:GetObject",
      "s3:ListBucket",
      "s3:ListBucketMultipartUploads",
      "s3:PutObject",
    ]
    resources = [
      local.github_actions_dev_bucket_arn,
      "${local.github_actions_dev_bucket_arn}/serverless/${var.service_name}-api/dev/*",
    ]
  }

  # Serverless Framework v4 creates and manages a regional deployment bucket
  # before the stack exposes an output. Keep the full S3 action set confined to
  # the framework's partition-and-region-specific bucket-name pattern and its
  # objects; no application, web, or other-stage bucket is included.
  statement {
    sid     = "ManageServerlessFrameworkDeploymentBucket"
    actions = ["s3:*"]
    resources = [
      local.github_actions_dev_framework_bucket_arn,
      "${local.github_actions_dev_framework_bucket_arn}/*",
      local.github_actions_dev_web_framework_bucket_arn,
      "${local.github_actions_dev_web_framework_bucket_arn}/*",
    ]
  }

  # The main-push DEV workflow syncs only the Terraform-owned dev SPA bucket.
  # Bucket listing and object read/write/delete are separated so neither action
  # can target another bucket, stage, or account.
  statement {
    sid       = "ListDevWebAssetBucket"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.web.arn]
  }

  statement {
    sid = "SyncDevWebAssets"
    actions = [
      "s3:DeleteObject",
      "s3:GetObject",
      "s3:PutObject",
    ]
    resources = ["${aws_s3_bucket.web.arn}/*"]
  }

  # Waiting for an invalidation requires GetInvalidation in addition to its
  # creation. Both actions are restricted to the Terraform-owned dev SPA
  # distribution and do not allow modifying its configuration.
  statement {
    sid = "InvalidateDevWebDistribution"
    actions = [
      "cloudfront:CreateInvalidation",
      "cloudfront:GetInvalidation",
    ]
    resources = [aws_cloudfront_distribution.web.arn]
  }

  statement {
    sid = "ManageDevLambdaFunctions"
    actions = [
      "lambda:AddPermission",
      "lambda:CreateFunction",
      "lambda:DeleteFunction",
      "lambda:GetFunction",
      "lambda:GetFunctionConfiguration",
      "lambda:GetPolicy",
      "lambda:ListVersionsByFunction",
      "lambda:PublishVersion",
      "lambda:RemovePermission",
      "lambda:TagResource",
      "lambda:UntagResource",
      "lambda:UpdateFunctionCode",
      "lambda:UpdateFunctionConfiguration",
    ]
    resources = [local.github_actions_dev_function_arn]
  }

  statement {
    sid = "ManageDevWebFunction"
    actions = [
      "lambda:CreateWebFunction",
      "lambda:CreateWebFunctionEndpoint",
      "lambda:CreateWebFunctionRevision",
      "lambda:DeleteResourcePolicy",
      "lambda:DeleteWebFunction",
      "lambda:DeleteWebFunctionEndpoint",
      "lambda:DeleteWebFunctionRevision",
      "lambda:GetResourcePolicy",
      "lambda:GetWebFunction",
      "lambda:GetWebFunctionEndpoint",
      "lambda:GetWebFunctionRevision",
      "lambda:ListTags",
      "lambda:ListWebFunctionEndpoints",
      "lambda:ListWebFunctionRevisions",
      "lambda:PutResourcePolicy",
      "lambda:TagResource",
      "lambda:UntagResource",
      "lambda:UpdateWebFunctionEndpoint",
    ]
    resources = [
      local.github_actions_dev_web_function_arn,
      "${local.github_actions_dev_web_function_arn}/*",
    ]
  }

  statement {
    sid       = "ListDevWebFunctions"
    actions   = ["lambda:ListWebFunctions"]
    resources = ["*"]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = [var.web_api_region]
    }
  }

  statement {
    sid = "ManageDevLambdaLogGroups"
    actions = [
      "logs:CreateLogGroup",
      "logs:DeleteLogGroup",
      "logs:DescribeLogGroups",
      "logs:PutRetentionPolicy",
      "logs:TagResource",
      "logs:UntagResource",
    ]
    resources = [
      local.github_actions_dev_log_group_arn,
      local.github_actions_dev_web_log_group_arn,
    ]
  }

  # The Serverless custom domain creates its own CloudFront distribution and
  # origin access control, whose ARNs are unknown before creation.
  statement {
    sid = "ManageDevWebApiDistribution"
    actions = [
      "cloudfront:CreateDistribution",
      "cloudfront:CreateOriginAccessControl",
      "cloudfront:DeleteDistribution",
      "cloudfront:DeleteOriginAccessControl",
      "cloudfront:GetDistribution",
      "cloudfront:GetOriginAccessControl",
      "cloudfront:TagResource",
      "cloudfront:UpdateDistribution",
      "cloudfront:UpdateOriginAccessControl",
    ]
    resources = [
      "arn:${data.aws_partition.current.partition}:cloudfront::${data.aws_caller_identity.current.account_id}:distribution/*",
      "arn:${data.aws_partition.current.partition}:cloudfront::${data.aws_caller_identity.current.account_id}:origin-access-control/*",
    ]
  }

  statement {
    sid    = "KeepTerraformWebDistributionReadOnly"
    effect = "Deny"
    actions = [
      "cloudfront:DeleteDistribution",
      "cloudfront:UpdateDistribution",
    ]
    resources = [aws_cloudfront_distribution.web.arn]
  }

  statement {
    sid = "ManageDevWebApiCertificate"
    actions = [
      "acm:AddTagsToCertificate",
      "acm:DescribeCertificate",
      "acm:ListCertificates",
      "acm:RequestCertificate",
    ]
    resources = ["*"]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = ["us-east-1"]
    }
  }

  statement {
    sid       = "FindDevWebApiHostedZone"
    actions   = ["route53:GetChange", "route53:ListHostedZones"]
    resources = ["*"]
  }

  dynamic "statement" {
    for_each = data.aws_route53_zone.web
    content {
      sid = "ManageDevWebApiRecords"
      actions = [
        "route53:ChangeResourceRecordSets",
        "route53:ListResourceRecordSets",
      ]
      resources = [statement.value.arn]
    }
  }

  # CloudFormation deletes the former HTTP API from the Seoul stack, and the
  # Serverless custom domain checks that the hostname is not an API Gateway domain.
  statement {
    sid = "ManageDevHttpApi"
    actions = [
      "apigateway:DELETE",
      "apigateway:GET",
    ]
    resources = [
      "arn:${data.aws_partition.current.partition}:apigateway:${var.aws_region}::/apis/*",
      "arn:${data.aws_partition.current.partition}:apigateway:${var.web_api_region}::/domainnames",
      "arn:${data.aws_partition.current.partition}:apigateway:${var.web_api_region}::/domainnames/*",
    ]
  }

  statement {
    sid = "ManageDevRetentionSchedule"
    actions = [
      "events:DeleteRule",
      "events:DescribeRule",
      "events:PutRule",
      "events:PutTargets",
      "events:RemoveTargets",
      "events:TagResource",
      "events:UntagResource",
    ]
    resources = [local.github_actions_dev_event_rule_arn]
  }

  # CloudWatch alarm and dashboard APIs do not support resource-level IAM
  # scoping; constrain them to the Terraform-known deployment regions.
  statement {
    sid = "ManageDevObservability"
    actions = [
      "cloudwatch:DeleteAlarms",
      "cloudwatch:DeleteDashboards",
      "cloudwatch:DescribeAlarms",
      "cloudwatch:GetDashboard",
      "cloudwatch:PutDashboard",
      "cloudwatch:PutMetricAlarm",
    ]
    resources = ["*"]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = local.github_actions_dev_deploy_regions
    }
  }

  statement {
    sid       = "PassOnlyDevLambdaExecutionRole"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.api_lambda_execution.arn]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com"]
    }
  }

  # Serverless Framework reads its framework-managed deployment parameter
  # (/serverless-framework/deployment/s3-bucket) before deploying. Restrict the
  # wildcard to this account and the data region while allowing all parameter
  # names so framework-managed paths remain deployable; the Web Function region
  # only exposes the framework's own parameters.
  statement {
    sid = "ReadDevDeploymentInputs"
    actions = [
      "ssm:GetParameter",
    ]
    resources = [
      "arn:${data.aws_partition.current.partition}:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/*",
      "arn:${data.aws_partition.current.partition}:ssm:${var.web_api_region}:${data.aws_caller_identity.current.account_id}:parameter/serverless-framework/*",
    ]
  }

  statement {
    sid       = "IdentifyDeploymentAccount"
    actions   = ["sts:GetCallerIdentity"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "github_actions_dev_deploy" {
  name   = "${local.github_actions_dev_deploy_role_name}-policy"
  role   = aws_iam_role.github_actions_dev_deploy.id
  policy = data.aws_iam_policy_document.github_actions_dev_deploy.json
}
