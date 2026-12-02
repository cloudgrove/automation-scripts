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
- type: Query
  field: getExample
  data_source: example_table
  runtime:
    name: APPSYNC_JS
    version: 1.0.0
  code: src/main/api/graphql/resolvers/example.mjs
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

Applications may declare reusable functions and default pipeline prefixes. Each data-source binding is the final operation; a binding with no data source is a checkpoint-only pipeline that preserves an implicit null-result field. Explicit `functions` on an entry replaces that type's defaults; application authorization contracts should prohibit removing mandatory checkpoints.

```yaml
appsync:
  graphql:
    bundle: true
    require_root_resolvers: true
    disable_caching: true
    functions:
      admission:
        name: application_admission
        data_source: identity
        code: src/main/api/graphql/functions/admission.mjs
    resolver_defaults:
      Query:
        functions: [admission]
      Mutation:
        functions: [admission]
```

Function entries require `name`, `data_source` and `code`. Resolver entries keep their existing `type`, `field`, `data_source` and optional `code` properties. Up to nine prefix functions may precede the data operation. Unit resolvers remain supported. Subscription admission stays in subscription request code so response-side enhanced filters retain their ownership; subscription pipeline prefixes are rejected. The tool imposes no application-specific authorization logic. `before` extensions are not supported.

With `bundle: true`, the application's root `src/package.json` must provide `esbuild` and `graphql`. Relative imports are bundled as ES modules; `@aws-appsync/*` utilities stay external. `code_defines` may provide explicit JSON constants as `{ value: ... }` or a public Lambda configuration binding:

```yaml
code_defines:
  __PUBLIC_CLIENT_IDS__:
    lambda:
      name: example-${env}-identity
      environment: [WEB_CLIENT_ID, MOBILE_CLIENT_ID]
```

Only the named attributes become the JSON array used by esbuild. Missing values fail deployment. Use this exclusively for public configuration: never select credentials, secrets or authorization tokens. Changed external configuration requires explicit GraphQL republishing (`AWS_EDA_COMPONENTS=graphql`).

Generated data-operation functions are reused whenever their data source, executable code and runtime are identical, including across queries and mutations. Names follow `<function_name_prefix><data_source>_<signature-hash>`; the default prefix is `cloudgrove_`. The 24-character SHA-256 signature suffix is stable across unchanged deployments and compiled-artifact replay. Changed code creates a new function before resolvers switch to it. GraphQL field identity remains available in the execution context, so generic Lambda dispatch keeps using the requested field. Explicitly declared shared functions retain their configured names.

`require_root_resolvers` validates schema coverage before publication and again against the installed schema, including subscriptions. `disable_caching` rejects API and resolver caching before publication. The deployer reads back every function's code, runtime and data source and every resolver's code, data source or exact ordered pipeline. A mismatch fails the release. The optional `api.authentication_type` asserts the expected default authentication mode.

The generated-function prefix is an application-owned namespace. Only after all declared resolvers pass read-back does the deployer inspect resolver references across all GraphQL object/interface types and remove obsolete functions in that namespace that are no longer referenced. Explicitly declared active functions, referenced functions and functions outside that namespace are retained. A failed resolver publication or verification never triggers cleanup. Durable infrastructure resources remain outside application deployment ownership. Deployment results report the total published function count, separate shared/domain counts and the obsolete-function removal count.

`push` now archives `schema.graphql`, `deployment.json` and individually named compiled `code/` bundles under the versioned GraphQL artifact prefix. The deployment JSON contains resolved application bindings and resolver declarations, allowing replay without the original source import tree. Download the full prefix and set `AWS_EDA_GRAPHQL_ARTIFACT_DIR` to replay it through the standard deploy command; the artifact's environment must match `ENV`. Keep the owning application's compatible Lambda/infrastructure revision and authorization/rollback prerequisites. Do not publish an unguarded artifact while live clients still depend on its checkpoint.

Run local deployment tooling tests with `node --test test/*.test.js`; the same checks run through `make test` and CircleCI.
