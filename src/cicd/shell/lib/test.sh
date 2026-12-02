#!/bin/bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "${SCRIPT_DIR}/../../../helpers/loaders.sh"
load_project_variables
shopt -s nullglob
TEST_FILES=("${PROJECT_DIR}/test/"*.test.js)
if [ "${#TEST_FILES[@]}" -gt 0 ]; then
  node --test "${TEST_FILES[@]}"
fi
