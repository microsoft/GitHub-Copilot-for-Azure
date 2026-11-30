#!/usr/bin/env bash
# Build the AzureBench agent package and, when SUBMIT=True, run the benchmark in MSBench.
#
# Usage: eval.sh
# Run from the repository root, signed in to Azure as the MSBench submitter.
# Environment:
#   BENCHMARK, MODEL, BACKEND  Passed to msbench-cli run.
#   CAPI            msbench = MSBench's autodev-test integration through the CES proxy
#                   ours    = our CAPI integration, read from KEY_VAULT
#   COPILOT_MODEL   Copilot CLI model, or auto for the model verified with CAPI.
#   USE_RUN_IDENTITY, SUBMIT, AUTHORIZE_CAPI  True or False.
#   OUTPUT_DIR      Receives agent-package/ and results/.
#   KEY_VAULT       Holds azurebench-capi-id and azurebench-capi-hmac (CAPI=ours only).
# Exit codes: 0 success, 1 a command or the run failed, 2 missing or invalid input.
set -euo pipefail

for name in BENCHMARK MODEL BACKEND CAPI COPILOT_MODEL USE_RUN_IDENTITY SUBMIT AUTHORIZE_CAPI OUTPUT_DIR; do
  if [ -z "${!name:-}" ]; then
    echo "Missing $name." >&2
    exit 2
  fi
done

# autodev-test serves opus-4.5; our integration serves opus-5.5 but not 4.5.
case "$CAPI" in
  msbench) default_model=sweagent-capi:claude-opus-4.5 ;;
  ours) default_model=sweagent-capi:claude-opus-5.5 ;;
  *) echo "CAPI must be msbench or ours." >&2; exit 2 ;;
esac
model="$COPILOT_MODEL"
if [ "$model" = auto ]; then
  model="$default_model"
fi

if [ "$SUBMIT" = True ] && [ "$CAPI" = ours ] && [ "$AUTHORIZE_CAPI" != True ]; then
  echo "CAPI=ours needs AUTHORIZE_CAPI=True: agent and benchmark code can read our CAPI credentials." >&2
  exit 2
fi

here="$(cd "$(dirname "$0")" && pwd)"
export PACKAGE_DIR="$OUTPUT_DIR/agent-package"
export RESULTS_DIR="$OUTPUT_DIR/results"

python -m pip install --no-input msbench-cli==0.3.70 msbench-agent-github-copilot-cli==0.0.28
bash "$here/build-agent.sh" "$here/../agent" "$model" "$BACKEND" "$PACKAGE_DIR"

if [ "$SUBMIT" != True ]; then
  echo "SUBMIT is not True: built the agent package only."
  exit 0
fi

if [ "$CAPI" = ours ]; then
  if [ -z "${KEY_VAULT:-}" ]; then
    echo "Missing KEY_VAULT." >&2
    exit 2
  fi
  GITHUB_COPILOT_INTEGRATION_ID="$(az keyvault secret show --vault-name "$KEY_VAULT" --name azurebench-capi-id --query value -o tsv)"
  CAPI_HMAC_KEY="$(az keyvault secret show --vault-name "$KEY_VAULT" --name azurebench-capi-hmac --query value -o tsv)"
  if [ -n "${TF_BUILD:-}" ]; then
    echo "##vso[task.setsecret]$GITHUB_COPILOT_INTEGRATION_ID"
    echo "##vso[task.setsecret]$CAPI_HMAC_KEY"
  fi
  export GITHUB_COPILOT_INTEGRATION_ID CAPI_HMAC_KEY
fi

bash "$here/run-eval.sh"
