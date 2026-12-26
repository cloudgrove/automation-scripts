function awseda_load_manifest() {
  local configured_manifest=${DEPLOYMENT_MANIFEST:-.cloudgrove/deployment-manifest.yml}

  if [[ "${configured_manifest}" = /* ]]; then
    AWS_EDA_CONFIG_FILE=${AWS_EDA_CONFIG_FILE:-${configured_manifest}}
  else
    AWS_EDA_CONFIG_FILE=${AWS_EDA_CONFIG_FILE:-${PROJECT_DIR}/${configured_manifest}}
  fi

  if [ ! -f "${AWS_EDA_CONFIG_FILE}" ]; then
    echo "Missing AWS EDA configuration: ${AWS_EDA_CONFIG_FILE}" >&2
    return 1
  fi
  if ! command -v yq >/dev/null 2>&1; then
    echo "yq is required to read ${AWS_EDA_CONFIG_FILE}" >&2
    return 1
  fi

  if [ -n "${AWS_EDA_CHANGED_FILES:-}" ]; then
    return 0
  fi

  local base_sha=${AWS_EDA_BASE_SHA:-}
  if [ -z "${base_sha}" ] && git -C "${PROJECT_DIR}" rev-parse HEAD^ >/dev/null 2>&1; then
    base_sha=HEAD^
  fi

  AWS_EDA_CHANGED_FILES=$(
    {
      if [ -n "${base_sha}" ]; then
        git -C "${PROJECT_DIR}" diff --name-only "${base_sha}" HEAD
      fi
      git -C "${PROJECT_DIR}" diff --name-only HEAD
      git -C "${PROJECT_DIR}" ls-files --others --exclude-standard
    } | sort -u
  )
}

function awseda_load_config() {
  awseda_load_manifest

  ENV=${ENV:-$(awseda_query -r '.default.environment // empty')}
  if [ -z "${ENV}" ]; then
    echo "ENV or default.environment in the deployment manifest is required" >&2
    return 1
  fi

  AWS_EDA_REVISION=${AWS_EDA_REVISION:-$(git -C "${PROJECT_DIR}" rev-parse HEAD)}
  AWS_EDA_LAMBDA_ARTIFACT_BUCKET=${AWS_EDA_LAMBDA_ARTIFACT_BUCKET:-$(awseda_render \
    "$(awseda_query -r '.lambda.artifact.bucket // empty')")}
  AWS_EDA_LAMBDA_ARTIFACT_PATH=${AWS_EDA_LAMBDA_ARTIFACT_PATH:-$(awseda_render \
    "$(awseda_query -r '.lambda.artifact.path // empty')")}
  AWS_EDA_GRAPHQL_ARTIFACT_BUCKET=${AWS_EDA_GRAPHQL_ARTIFACT_BUCKET:-$(awseda_render \
    "$(awseda_query -r '.appsync.graphql.artifact.bucket // empty')")}
  AWS_EDA_GRAPHQL_ARTIFACT_PATH=${AWS_EDA_GRAPHQL_ARTIFACT_PATH:-$(awseda_render \
    "$(awseda_query -r '.appsync.graphql.artifact.path // empty')")}

  if [ -z "${AWS_EDA_LAMBDA_ARTIFACT_BUCKET}" ] || [ -z "${AWS_EDA_LAMBDA_ARTIFACT_PATH}" ]; then
    echo "lambda.artifact.bucket and lambda.artifact.path are required in the deployment manifest" >&2
    return 1
  fi
  if [ -z "${AWS_EDA_GRAPHQL_ARTIFACT_BUCKET}" ] || [ -z "${AWS_EDA_GRAPHQL_ARTIFACT_PATH}" ]; then
    echo "appsync.graphql.artifact.bucket and appsync.graphql.artifact.path are required in the deployment manifest" >&2
    return 1
  fi
}

function awseda_query() {
  yq -o=json '.' "${AWS_EDA_CONFIG_FILE}" | jq "$@"
}

function awseda_render() {
  local value=$1
  value=${value//\$\{env\}/${ENV}}
  echo "${value//\$\{version\}/${AWS_EDA_REVISION}}"
}

function awseda_function_artifact_key() {
  local function_id=$1
  local configured_name
  local function_name

  configured_name=$(awseda_query -r --arg function_id "${function_id}" '.lambda.functions[$function_id].name')
  function_name=$(awseda_render "${configured_name}")
  echo "${AWS_EDA_LAMBDA_ARTIFACT_PATH%/}/${function_name}.zip"
}

function awseda_function_artifact_path() {
  local function_id=$1
  local configured_artifact

  configured_artifact=$(awseda_query -r --arg function_id "${function_id}" \
    '.lambda.functions[$function_id].artifact // ("src/dist/" + $function_id + ".zip")')
  echo "${PROJECT_DIR}/${configured_artifact}"
}

function awseda_graphql_schema_path() {
  local configured_schema

  configured_schema=$(awseda_query -r '.appsync.graphql.api.schema // "src/dist/api/graphql/schema.graphql"')
  echo "${PROJECT_DIR}/${configured_schema}"
}

function awseda_graphql_schema_key() {
  echo "${AWS_EDA_GRAPHQL_ARTIFACT_PATH%/}/schema.graphql"
}

function awseda_graphql_resolver_key() {
  local resolver_file=$1
  echo "${AWS_EDA_GRAPHQL_ARTIFACT_PATH%/}/$(basename "${resolver_file}")"
}

function awseda_graphql_resolver_dir() {
  echo "${PROJECT_DIR}/.cloudgrove/appsync/resolvers"
}

function awseda_graphql_changed() {
  if [ -n "${AWS_EDA_GRAPHQL_ARTIFACT_DIR:-}" ]; then return 0; fi
  local configured_source
  local config_path
  local changed_path

  if ! awseda_query -e '.appsync.graphql' >/dev/null; then
    return 1
  fi

  if [ -n "${AWS_EDA_COMPONENTS:-}" ]; then
    case ",${AWS_EDA_COMPONENTS}," in
      *,all,*|*,appsync,*|*,graphql,*)
        return 0
        ;;
      *)
        return 1
        ;;
    esac
  fi

  configured_source=$(awseda_query -r '.appsync.graphql.api.source // empty')
  config_path="${AWS_EDA_CONFIG_FILE#${PROJECT_DIR}/}"
  while IFS= read -r changed_path; do
    case "${changed_path}" in
      "${configured_source}"|"${configured_source}"/*|.cloudgrove/appsync/resolvers/*|src/package.json|src/package-lock.json|"${config_path}")
        return 0
        ;;
    esac
  done <<< "${AWS_EDA_CHANGED_FILES}"

  return 1
}

function awseda_load_affected_functions() {
  if [ "${AWS_EDA_AFFECTED_FUNCTIONS+x}" = x ]; then
    return 0
  fi

  local helper_dir
  helper_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  AWS_EDA_AFFECTED_FUNCTIONS=$(
    awseda_query -c '.lambda.functions // {}' |
      PROJECT_DIR="${PROJECT_DIR}" \
      AWS_EDA_CONFIG_FILE="${AWS_EDA_CONFIG_FILE}" \
      AWS_EDA_CHANGED_FILES="${AWS_EDA_CHANGED_FILES}" \
      node "${helper_dir}/select-affected-functions.js"
  )
}

function awseda_function_changed() {
  local function_id=$1
  local affected_function

  if [ -n "${AWS_EDA_COMPONENTS:-}" ]; then
    case ",${AWS_EDA_COMPONENTS}," in
      *,all,*|*,"${function_id}",*)
        return 0
        ;;
      *)
        return 1
        ;;
    esac
  fi

  awseda_load_affected_functions
  while IFS= read -r affected_function; do
    if [ "${affected_function}" = "${function_id}" ]; then
      return 0
    fi
  done <<< "${AWS_EDA_AFFECTED_FUNCTIONS}"

  return 1
}

function awseda_push_function_artifacts() {
  awseda_load_config

  while IFS= read -r function_id; do
    local artifact_key
    local artifact_path

    if ! awseda_function_changed "${function_id}"; then
      echo " - Skipping unchanged Lambda ${function_id}"
      continue
    fi

    artifact_path=$(awseda_function_artifact_path "${function_id}")
    artifact_key=$(awseda_function_artifact_key "${function_id}")

    if [ ! -f "${artifact_path}" ]; then
      echo "Missing artifact for ${function_id}: ${artifact_path}" >&2
      return 1
    fi

    echo " - Pushing ${function_id} artifact to s3://${AWS_EDA_LAMBDA_ARTIFACT_BUCKET}/${artifact_key}"
    aws s3 cp "${artifact_path}" "s3://${AWS_EDA_LAMBDA_ARTIFACT_BUCKET}/${artifact_key}" --only-show-errors
  done < <(awseda_query -r '.lambda.functions | keys[]')
}

function awseda_push_graphql_artifacts() {
  awseda_load_config

  if ! awseda_graphql_changed; then
    echo " - Skipping unchanged GraphQL API"
    return 0
  fi

  local helper_dir
  local config_file
  local artifact_dir
  helper_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  config_file=$(mktemp)
  artifact_dir=$(mktemp -d)
  awseda_query '.appsync.graphql' > "${config_file}"
  PROJECT_DIR="${PROJECT_DIR}" ENV="${ENV}" node "${helper_dir}/appsync.js" "${config_file}" "$(awseda_graphql_schema_path)" --package "${artifact_dir}"
  aws s3 cp "${artifact_dir}/" "s3://${AWS_EDA_GRAPHQL_ARTIFACT_BUCKET}/${AWS_EDA_GRAPHQL_ARTIFACT_PATH%/}/" --recursive --only-show-errors
  rm -rf "${artifact_dir}"
  rm -f "${config_file}"
}

function awseda_deploy_functions() {
  awseda_load_config

  while IFS= read -r function_id; do
    local artifact_key
    local configured_name
    local function_name

    if ! awseda_function_changed "${function_id}"; then
      echo " - Skipping unchanged Lambda ${function_id}"
      continue
    fi

    configured_name=$(awseda_query -r --arg function_id "${function_id}" '.lambda.functions[$function_id].name')
    function_name=$(awseda_render "${configured_name}")
    artifact_key=$(awseda_function_artifact_key "${function_id}")

    echo " - Deploying ${function_id} code to ${function_name}"
    aws lambda update-function-code \
      --function-name "${function_name}" \
      --s3-bucket "${AWS_EDA_LAMBDA_ARTIFACT_BUCKET}" \
      --s3-key "${artifact_key}" \
      --output json >/dev/null
    aws lambda wait function-updated-v2 --function-name "${function_name}"
  done < <(awseda_query -r '.lambda.functions | keys[]')
}

function awseda_wait_for_schema() {
  local api_id=$1
  local attempts=0
  local status
  local details

  while [ "${attempts}" -lt 60 ]; do
    status=$(aws appsync get-schema-creation-status --api-id "${api_id}" --query status --output text)
    case "${status}" in
      SUCCESS)
        return 0
        ;;
      FAILED)
        details=$(aws appsync get-schema-creation-status --api-id "${api_id}" --query details --output text)
        echo "AppSync schema deployment failed: ${details}" >&2
        return 1
        ;;
    esac
    attempts=$((attempts + 1))
    sleep 2
  done

  echo "Timed out waiting for AppSync schema deployment" >&2
  return 1
}

function awseda_deploy_graphql() {
  awseda_load_config

  if ! awseda_graphql_changed; then
    echo " - Skipping unchanged GraphQL API"
    return 0
  fi

  local helper_dir
  local config_file
  local schema_path
  helper_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  config_file=$(mktemp)
  schema_path=$(awseda_graphql_schema_path)
  awseda_query '.appsync.graphql' > "${config_file}"
  PROJECT_DIR="${PROJECT_DIR}" ENV="${ENV}" node "${helper_dir}/appsync.js" "${config_file}" "${schema_path}"
  local result=$?
  rm -f "${config_file}"
  return "${result}"
}

# Workflow templates are application artifacts. SSM supplies infrastructure bindings at deploy time.
function awseda_workflows_changed() {
  if [ -n "${AWS_EDA_WORKFLOW_ARTIFACT_DIR:-}" ]; then return 0; fi
  if ! awseda_query -e '(.sfn // .stepfunctions).workflows | length > 0' >/dev/null; then return 1; fi
  if [ -n "${AWS_EDA_COMPONENTS:-}" ]; then
    case ",${AWS_EDA_COMPONENTS}," in
      *,all,*|*,sfn,*|*,stepfunctions,*|*,workflows,*) return 0 ;;
      *) return 1 ;;
    esac
  fi
  local changed_path source_path
  while IFS= read -r changed_path; do
    if [ "${changed_path}" = "${AWS_EDA_CONFIG_FILE#${PROJECT_DIR}/}" ]; then return 0; fi
    while IFS= read -r source_path; do
      if [ "${changed_path}" = "${source_path}" ]; then return 0; fi
    done < <(awseda_query -r '(.sfn // .stepfunctions).workflows[] | .code // .source // empty')
  done <<< "${AWS_EDA_CHANGED_FILES}"
  return 1
}

function awseda_package_workflows() (
  awseda_load_manifest
  if ! awseda_workflows_changed; then echo ' - Skipping unchanged workflows'; return 0; fi
  local helper_dir config_file
  helper_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  config_file=$(mktemp)
  trap 'rm -f "${config_file}"' EXIT
  awseda_query '.sfn // .stepfunctions' > "${config_file}"
  PROJECT_DIR="${PROJECT_DIR}" node "${helper_dir}/stepfunctions.js" package "${config_file}" "${PROJECT_DIR}/src/dist/stepfunctions/deployment.json"
)

function awseda_workflow_artifact_location() {
  local bucket prefix
  bucket=$(awseda_render "$(awseda_query -r '(.sfn // .stepfunctions).artifact.bucket // empty')")
  prefix=$(awseda_render "$(awseda_query -r '(.sfn // .stepfunctions).artifact.path // empty')")
  if [ -z "${bucket}" ] || [ -z "${prefix}" ]; then
    echo 'sfn.artifact.bucket and path are required' >&2
    return 1
  fi
  echo "s3://${bucket}/${prefix%/}/deployment.json"
}

function awseda_push_workflows() (
  awseda_load_config
  if ! awseda_workflows_changed; then echo ' - Skipping unchanged workflows'; return 0; fi
  local destination helper_dir artifact
  destination=$(awseda_workflow_artifact_location)
  helper_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  artifact=$(mktemp)
  trap 'rm -f "${artifact}"' EXIT
  ENV="${ENV}" node "${helper_dir}/stepfunctions.js" bind "${PROJECT_DIR}/src/dist/stepfunctions/deployment.json" "${artifact}"
  aws s3 cp "${artifact}" "${destination}" --only-show-errors
)

function awseda_deploy_workflows() (
  awseda_load_config
  if ! awseda_workflows_changed; then echo ' - Skipping unchanged workflows'; return 0; fi
  local helper_dir artifact_dir source
  helper_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  artifact_dir=$(mktemp -d)
  trap 'rm -rf "${artifact_dir}"' EXIT
  if [ -n "${AWS_EDA_WORKFLOW_ARTIFACT_DIR:-}" ]; then
    source="${AWS_EDA_WORKFLOW_ARTIFACT_DIR}/deployment.json"
  else
    source="${artifact_dir}/deployment.json"
    aws s3 cp "$(awseda_workflow_artifact_location)" "${source}" --only-show-errors
  fi
  ENV="${ENV}" node "${helper_dir}/stepfunctions.js" deploy "${source}"
)
