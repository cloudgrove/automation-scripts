#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "${SCRIPT_DIR}/../../../helpers/loaders.sh"
source "${SCRIPT_DIR}/../../../helpers/domains/awseda.sh"

load_project_variables
awseda_push_function_artifacts
awseda_push_graphql_artifacts
awseda_push_workflows
