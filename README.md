# About this repo
This repo hosts automation scripts.

# CI/CD Environment Variables

## NPM
- `NPM_VERSION_PREID` is optional, and can hold the suffix added to the version of the built NPM packages.

# AWS event-driven application scripts

Projects that package independently deployable AWS Lambda functions together with application-owned GraphQL schemas and
resolvers can set:

```text
PROJECT_TYPE=awseda/bin
```

The project must provide a workspace-root `package.json` with repository-wide `build`, `test`, and lint scripts. Each Lambda
declared in the deployment manifest must be an npm workspace with a `build` script. The root build script merges domain SDL
files for the configured GraphQL source. The shared `make package` lifecycle maps the Git diff to changed workspaces,
follows local workspace dependencies to select affected Lambdas, writes the selected ZIP artifacts, and writes an affected
GraphQL schema to
`src/dist/api/graphql/schema.graphql`. When Docker is unavailable, the build lifecycle runs the same test, lint, and packaging
flow directly.

Deployment is described by the YAML file referenced by `DEPLOYMENT_MANIFEST` in `project.env`, defaulting to
`.cloudgrove/deployment-manifest.yml`. Function entries map a source directory to an existing Lambda name. Their build
scripts write to a function-local `dist/` directory by default, with an optional `build` override, and their ZIP artifacts
default to
`src/dist/<function-id>.zip`, with an optional `artifact` override. The AppSync entry maps its colocated domain schemas and
resolver bindings to an existing GraphQL API. Paths are relative to the project root. Names can contain `${env}`, expanded from
`ENV` or the configuration's `default.environment`:

```yaml
default:
  environment: gamma
appsync:
  graphql:
    artifact:
      bucket: example-${env}-artifacts
      path: example-backend/${version}/appsync/graphql
    api:
      name: example-${env}-graphql
      source: src/main/api/graphql
lambda:
  artifact:
    bucket: example-${env}-artifacts
    path: example-backend/${version}/lambda
  functions:
    google-integration:
      name: example-${env}-google-integration
      source: src/main/functions/google-integration
```

Resolver-set YAML files live under `.cloudgrove/appsync/resolvers/` and require `type` and `field`, with `data_source` for each data operation. A declared pipeline may omit its data source to preserve a null-result field. A bare entry creates a standard unit resolver. An entry can deploy AppSync JavaScript from a path relative to the project root by adding `code`. The optional `runtime` stanza defaults to `APPSYNC_JS` version `1.0.0`:

```yaml
- field: getExample
  type: Query
  data_source: example_table
  runtime:
    name: APPSYNC_JS
    version: 1.0.0
  code: src/main/api/graphql/resolvers/example.mjs
  middleware: []
```

`push` copies selected Lambda ZIPs and versioned GraphQL deployment artifacts to the configured artifact buckets and paths. GraphQL artifacts include the compiled schema, resolved deployment JSON and compiled function/resolver bundles. `${version}` expands to the Git revision and `${env}` expands to the AWS environment. `deploy` updates selected Lambda functions from their S3 objects, then publishes the schema, functions and resolvers using standard CloudGrove tooling. Terraform or an equivalent infrastructure system must create the artifact bucket, Lambda functions, AppSync APIs, data sources and IAM roles before these scripts run.

Lambda selection uses the Git diff and npm workspace dependency graph; changing a shared workspace rebuilds every Lambda that
depends on it. Changes to the workspace-root package or lock file, or to the deployment manifest, rebuild every Lambda.
Local production dependencies declared with `file:` are copied into the isolated staging directory and installed as regular package contents, so shared workspaces are included in the resulting Lambda ZIP without repository-relative symlinks.
GraphQL selection is derived from its configured source directory. By default the comparison uses `HEAD^`; set
`AWS_EDA_BASE_SHA` for another comparison base, or set `AWS_EDA_COMPONENTS=google-integration` (comma-separated, or `all`) for
an explicit manual deployment.

# Declarative AppSync application deployment (1.7.0-rc)

CloudGrove owns application schema, AppSync functions and resolvers. An infrastructure provisioner owns APIs, data sources, IAM and Lambda resources. The deployer resolves exactly the API declared in the manifest; it never discovers or modifies another application's API. Missing sources fail deployment. `make deploy` publishes selected Lambda prerequisites before GraphQL, using the standard `awseda/bin/deploy.sh` entrypoint.

Applications declare reusable AppSync functions in the deployment manifest and select an ordered `middleware` list on each resolver entry. Middleware runs before the data-source operation. A binding with no data source is a middleware-only pipeline that preserves an implicit null-result field. Use `middleware: []` for a direct unit resolver. Application authorization contracts should require mandatory checkpoints to appear first while allowing operation-specific checks or preflights afterward.

```yaml
appsync:
  graphql:
    deployment:
      bundle: true
      require_root_resolvers: true
      disable_caching: true
    functions:
      admission:
        data_source: identity
        code: src/main/api/graphql/functions/admission.mjs
```

Select middleware in the existing resolver-set YAML, for example `.cloudgrove/appsync/resolvers/example.yml`:

```yaml
- field: exampleHealth
  type: Query
  data_source: example
  middleware: []
- field: getExample
  type: Query
  data_source: example
  middleware:
    - admission
- field: saveExample
  type: Mutation
  data_source: example
  middleware:
    - admission
```

Sort resolver entries within each YAML file lexicographically by `field`; list `field` first and `middleware` last within every entry. Middleware names reference entries in the manifest's `functions` registry. Append further declared function keys to an operation's list for operation-specific preflights; execution follows list order, then invokes the data-source operation. An absent list defaults to no middleware in new manifests. Null/non-list values, unknown names, excessive stages and simultaneous per-entry `middleware`/`functions` declarations are rejected before schema publication. Subscription entries must have empty middleware; admission and response filters stay in subscription resolver code.

Historical `resolver_defaults` and per-entry `functions` declarations remain supported for older manifests and artifact replay. An explicit `middleware` list replaces historical type defaults, including when the list is empty. New applications should declare middleware per resolver instead of using type defaults. Compiled artifacts preserve the per-entry lists and their order.

Deployment settings belong under `appsync.graphql.deployment`. They apply to both unit and pipeline resolvers and do not require AppSync functions. Older manifests with flat `bundle`, `disable_caching` and `require_root_resolvers` settings remain supported; each explicitly supplied nested value takes precedence, including `false`. Compiled artifacts store the normalized nested settings and disable bundling for replay because their code is already bundled.

Function entries require `data_source` and `code`; omit `name` to use automatic service/resource/timestamp naming, or set it explicitly when a fixed physical name is required. A project may instead supply one `${timestamp}` placeholder in its `name`, for example `name: authorization_${timestamp}`. CloudGrove expands that placeholder generically and preserves an existing matching name on unchanged deployments and artifact replay. Project-specific prefixes and purpose labels belong in the application manifest, never in this automation library. Resolver entries keep their existing `type`, `field`, `data_source` and optional `code` properties. Up to nine middleware functions may precede the data operation. Unit resolvers remain supported. Subscription admission stays in subscription request code so response-side enhanced filters retain their ownership; subscription pipeline prefixes are rejected. The tool imposes no application-specific authorization logic. `before` extensions are not supported.

With `deployment.bundle: true`, the application's root `src/package.json` must provide `esbuild` and `graphql`. Relative imports are bundled as ES modules; `@aws-appsync/*` utilities stay external. Put public runtime configuration in native AppSync API environment variables through the infrastructure provisioner and access it as `ctx.env.<VARIABLE_NAME>` in resolver/function code. Application deployment does not need to inspect another Lambda's configuration or substitute resource IDs into compiled source. Configure required API variables before publishing application code that reads them. Never store credentials, secrets or tokens in public configuration.

Historical manifests and compiled artifacts using `code_defines` remain supported for replay compatibility, including their explicit public-binding verification. New deployments should use native API environment variables for runtime configuration.

Automatically named functions follow `<aws-service>_<resource>_<timestamp>`, such as `lambda_contact_20261010101010` and `dynamodb_contact_legacy_20261010101010`. The resource is the logical data-source name; DynamoDB names omit a trailing `_table` infix before `_legacy` or the end of the name. Timestamps are UTC deployment versions in `YYYYMMDDHHmmss` format. New versions sharing a resource within the same second receive successive available timestamp values. Shared functions and domain functions have separate roles, so a checkpoint and domain dispatcher using the same Lambda remain distinct. A `lambda_` prefix identifies the data source; the function itself executes in AppSync.

`deployment.require_root_resolvers` validates schema coverage before publication and again against the installed schema, including subscriptions. `deployment.disable_caching` rejects API and resolver caching before publication. The deployer reads back every function's code, runtime and data source and every resolver's code, runtime, data source or exact ordered pipeline. Resolver bindings already matching the authoritative AWS listing are retained without another write; changed bindings are published and read back individually. A mismatch fails the release. The optional `api.authentication_type` asserts the expected default authentication mode.

Generated data-operation functions are reused whenever their data source, executable code and runtime are identical, including across queries and mutations. CloudGrove records ownership and role in the function description: `cloudgrove:datasource` or `cloudgrove:middleware`. An existing owned function with matching role, code, source and runtime retains its name and timestamp, including on compiled-artifact replay. Changed code creates a new timestamped function before resolver switching. GraphQL field identity remains available in the execution context, so generic Lambda dispatch keeps using the requested field. Explicitly named shared functions retain their configured names. Previously deployed `cloudgrove:domain` and `cloudgrove:shared:<manifest-key>` descriptions remain recognized for reuse and reference-safe cleanup; reused generated functions are relabeled in place. Middleware keys remain in the manifest and pipeline declaration, independently of these role descriptions.

Only after all declared resolvers pass read-back does the deployer inspect resolver references across all GraphQL object/interface types and remove obsolete owned functions that are no longer referenced. Names alone do not establish ownership of timestamped functions. The legacy `function_name_prefix` option remains available solely for retiring unreferenced functions in an older application-owned namespace; omit it from new manifests. Active, referenced and unmanaged functions are retained. A failed resolver publication or verification never triggers cleanup. Durable infrastructure resources remain outside application deployment ownership. Deployment results report the total published function count, separate shared/domain counts and the obsolete-function removal count.

`push` now archives `schema.graphql`, `deployment.json` and individually named compiled `code/` bundles under the versioned GraphQL artifact prefix. The deployment JSON contains resolved application bindings and resolver declarations, allowing replay without the original source import tree. Download the full prefix and set `AWS_EDA_GRAPHQL_ARTIFACT_DIR` to replay it through the standard deploy command; the artifact's environment must match `ENV`. Keep the owning application's compatible Lambda/infrastructure revision and authorization/rollback prerequisites. Do not publish an unguarded artifact while live clients still depend on its checkpoint.

Run local deployment tooling tests with `node --test test/*.test.js`; the same checks run through `make test` and CircleCI.

# Application-owned Step Functions definitions

Declare workflows alongside Lambda and AppSync in `.cloudgrove/deployment-manifest.yml`:

```yaml
sfn:
  artifact:
    bucket: example.${env}.artifacts
    path: example-backend/${version}/sfn
  workflows:
    prospecting:
      code: src/main/workflows/prospecting.asl.json
      input:
        structure: json
        medium: ssm
        path: /example/${env}/workflows/prospecting/deployment/inputs
```

The legacy `stepfunctions` key is accepted when `sfn` is absent. Existing workflow entries using `source` and `deployment_parameter` also remain supported.

ASL sources must be valid JSON. Use string placeholders such as `"${function_arn}"` and `"${task_subnet_ids}"`; an exact placeholder is replaced with the binding's JSON value, preserving arrays and booleans. Embedded placeholders accept strings only. Missing bindings fail deployment; Step Functions JSONPath and intrinsic expressions are preserved.

An infrastructure provisioner creates the state machine, execution role, logging, alarms, and a public SSM String parameter with this shape:

```json
{
  "state_machine_arn": "arn:aws:states:us-east-1:123456789012:stateMachine:example-dev-prospecting",
  "substitutions": {
    "function_arn": "arn:aws:lambda:us-east-1:123456789012:function:example-dev-prospecting",
    "task_subnet_ids": ["subnet-123", "subnet-456"]
  }
}
```

Terraform should bootstrap new state machines with a failing `ApplicationNotDeployed` state and `ignore_changes = [definition]`. Existing definitions remain installed during the ownership handoff. Infrastructure must be applied before the first application workflow deployment and whenever deployment coordinates change. The SSM document must contain no secrets. Retain execution-role permissions for every task the application definition invokes.

`package` writes environment-neutral templates to `src/dist/stepfunctions/deployment.json` without AWS access. `push` binds the artifact to `ENV` and uploads it to the revision-specific S3 prefix. `deploy` downloads that artifact after deploying Lambda and GraphQL prerequisites, resolves current SSM bindings, validates every selected definition with `aws stepfunctions validate-state-machine-definition`, and updates definitions with `aws stepfunctions update-state-machine`. It preserves roles/logging, skips semantically identical definitions, and verifies updates by read-back with bounded retries. Multiple workflows are prevalidated together, but AWS updates are not transactional; a later failure may leave earlier updates installed. Existing executions continue with their original definition.

Workflow source or manifest changes select workflow deployment. Set `AWS_EDA_COMPONENTS=sfn` (also accepts `workflows`, `stepfunctions`, and `all`) to force it after infrastructure-only changes. Workflow selection currently deploys the manifest's complete workflow set. To replay an archived artifact, download `deployment.json` to a directory and set `AWS_EDA_WORKFLOW_ARTIFACT_DIR` for the standard deploy command; its environment must match `ENV`. Replay resolves current infrastructure bindings, so retain compatible Lambda/runtime versions. Removing a manifest entry does not delete its state machine.

Deployment credentials need artifact-bucket read/write, `ssm:GetParameter` for declared deployment parameters, `states:DescribeStateMachine` and `states:UpdateStateMachine` for target machines, and `states:ValidateStateMachineDefinition` (resource `*`). AWS CLI must support that validation command. The existing Lambda/AppSync deployment permissions remain required by their respective stages.
