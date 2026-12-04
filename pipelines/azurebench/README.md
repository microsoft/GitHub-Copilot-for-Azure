# AzureBench pipelines

Two manual Azure DevOps pipelines:

- [`../azurebench-release.yml`](../azurebench-release.yml) validates a
  benchmark release from any branch, then publishes it to the MSBench Registry
  after the configured environment checks pass. It has no run options; the Run pipeline panel shows only an informational "about" note.
- [`../azurebench-eval.yml`](../azurebench-eval.yml) runs a published release
  with the GitHub Copilot CLI agent plus the Azure skills plugin, waits, and
  passes only if every requested task is resolved.

They are separate because releasing is rare, permanent and needs Registry
rights, while runs are frequent, can create billable Azure resources and need
CES submit rights. Publish a version once, then run it many times.

Both extend the 1ES Official pipeline template, because the `azure-sdk`
organization fails pipelines that don't (1ES Drift Management check).

The eval pipeline defaults to `azurebench@1.0.0`, which contains one task, the
Azure Functions deployment test in
[`benchmarks/azurebench`](../../benchmarks/azurebench/README.md).

## What's in this folder

The YAML only installs tools and calls these scripts, so each step can be
read, tested and run on its own. The TypeScript helpers live under
[`scripts/src/azurebench/`](../../scripts/src/azurebench) and use the existing
`scripts` package's `node --import tsx` runtime and Vitest tests. Both pipelines
install that package with `npm ci --prefix scripts`; Python is only used to
install `msbench-cli`.

| Script | What it does |
| --- | --- |
| [`combine.ts`](../../scripts/src/azurebench/combine.ts) | Merges this repository's dataset with the external sources' exported artifacts into one dataset, one split per source, and pins this repository's rows to its commit |
| [`scripts/release.sh`](scripts/release.sh) | `validate` or `publish`: runs `check-release.ts`, then `msbench-cli registry add benchmark --validate-only`, and when publishing, the real add |
| [`check-release.ts`](../../scripts/src/azurebench/check-release.ts) | Checks the metadata and dataset agree, every git task pin is a pushed commit containing the task, and Azure Blob rows have the right shape |
| [`scripts/eval.sh`](scripts/eval.sh) | The eval pipeline's only step: picks the model, installs the CLIs, runs `build-agent.sh`, and, when submitting, reads Key Vault secrets (`capi=ours`) and runs `run-eval.sh` |
| [`scripts/build-agent.sh`](scripts/build-agent.sh) | Builds the agent package: the official Copilot CLI agent files plus [`agent/`](agent) |
| [`scripts/run-eval.sh`](scripts/run-eval.sh) | Picks the CAPI credentials and run identity, runs `msbench-cli run`, then `check-results.ts` |
| [`check-results.ts`](../../scripts/src/azurebench/check-results.ts) | Prints the run ID (in ADO also tags the build `msbench-run-<id>` and sets `RunEval.RUN_ID` for the "Display run ID" step) and passes only if every requested task is resolved |

Each script documents its inputs and exit codes at the top. Run the shell
scripts from the repository root. Invoke the helpers with
`npm --prefix scripts run azurebench:combine -- <sources.json> <artifacts-dir> <output-dir>`,
`azurebench:check-release`, or `azurebench:check-results`; path arguments are
relative to the repository root, even though npm runs the helpers in `scripts/`.

## Set up in Azure DevOps (once)

1. Create a YAML pipeline for each file.
2. Create the environment `azurebench-release` and add an approval check to it.
   The YAML environment reference does not configure approvals; add the check
   under **Approvals and checks** in Azure DevOps.
3. Both pipelines use the Azure service connection `azurebench_sc` (workload
   identity federation, managed identity `azurebench-ado-sc-wif`). Authorize it
   for both pipelines. Its identity needs CES access to submit runs, Registry
   Owner/Editor rights to publish, Reader on the benchmark if it is private,
   Get and List on the `azurebench-kv` secrets (for example **Key Vault
   Secrets User**), and access to MSBench's encryption service for
   `--encrypted-env`. A run or publish that worked with your own account does
   not prove the pipeline identity is allowed. MSBench sees this identity as a
   service principal, so grant Registry roles with
   `--principal-type service-principal`; a `managed-identity` binding does not
   match. An identity can have only one binding, so revoke a wrong one first.
4. Install the CES App on this GitHub repository so MSBench workers can check
   out the tasks during an eval.
5. In Key Vault `azurebench-kv`, store our approved **test** CAPI integration
   ID and HMAC key as secrets `azurebench-capi-id` and `azurebench-capi-hmac`.
   Never put their values in YAML or pipeline parameters.
6. For BYOI runs, set pipeline variables `RUN_IDENTITY_CLIENT_ID`,
   `RUN_IDENTITY_TENANT_ID` and `RUN_IDENTITY_SUBSCRIPTION_ID` on the
   `azurebench-eval` pipeline (not secrets, but kept out of this public repo).
   The run identity must already have the Azure access the test needs.

To use different names, change the `serviceConnection` variable or the
`KEY_VAULT` value in the YAML. The pipelines do not create identities,
roles, secrets or Registry permissions. The release pipeline never reads CAPI
secrets.

## Release

Every release combines the latest `dataset.jsonl` from each source in
[`benchmarks/azurebench/sources.json`](../../benchmarks/azurebench/sources.json)
into one `azurebench` release, one named split per source:

| Split | Repository | Dataset | Branch |
| --- | --- | --- | --- |
| `azure-skills` | this repository | `benchmarks/azurebench/dataset.jsonl` | the branch the pipeline runs on |
| `azure-sdk` | `Azure/azure-sdk-pr` | the `azure-sdk-split` artifact, generated by the **ExportAzureSdk** stage from the Vally evals in `azurebench/tasks.json` | `branch` in `sources.json` (must match the `azure_sdk` resource `ref` in the YAML) |

This pipeline stays the only publisher of `azurebench`, because a release
holds exactly one dataset and can never be changed.

1. Change the tasks and datasets and push (see
   [`benchmarks/azurebench`](../../benchmarks/azurebench/README.md)).
2. Queue `azurebench-release` on your branch. The **ExportAzureSdk** stage
   exports the `azure-sdk` tasks and uploads their ZIPs (see below). The
   **Validate** stage merges the sources, checks the dataset and pins, runs
   `--validate-only` (writes nothing) and saves the release files as the
   `azurebench-release` artifact.
3. After validation succeeds, approve the `azurebench-release` environment
   to let the same run publish. **Publish** downloads that artifact, so it
   publishes exactly what was validated; it checks it again and runs
   `--validate-only` once more before the real add. Publish is included for
   every branch, but failed or canceled validation prevents it from running.

The version is always `1.0.<build id>`. Registry versions are immutable and
never reused; build IDs never repeat and keep increasing, so the newest
release is also the highest version, which a bare `azurebench` selector
resolves to.

Run a single source with `--benchmark azurebench.azure-sdk`, or everything with
`--benchmark azurebench@<version>`.

The benchmark name (`azurebench`), metadata (`benchmarks/azurebench/registry.json`)
and MSBench backend (`ces-dev1`, the MSBench service environment our CES
access and Registry entries live in) are fixed variables. The benchmark is
currently private: only principals with a Registry binding
(`msbench-cli registry permissions`) can see or run it. See
[Making the benchmark public](#making-the-benchmark-public-planned).

### How the sources are merged

1. The **ExportAzureSdk** stage checks out `azure-sdk` at the latest commit of
   its branch and runs `eng/pipelines/templates/steps/azurebench-export.yml`
   from that checkout: it exports each Vally eval in `azurebench/tasks.json` to
   a Harbor task ZIP, uploads new ZIPs as `tasks/<instance_id>/<sha256>.zip`
   (never overwriting) to the `task_storage` container with the
   `azurebench_storage_sc` service connection, and saves the source's
   `dataset.jsonl` and `source.json` (repository and exported commit) as the
   `azure-sdk-split` artifact. This stage runs azure-sdk-pr code, so it never
   gets the Registry connection. See
   `sdk-agentic-evaluations/Evaluations/azurebench/README.md` in that repository.
   The Validate stage checks out only this repository and downloads each
   source's artifact into `$(artifactsDir)/<artifact>`.
2. `combine.ts` writes the merged `dataset.jsonl`, one `splits/<split>.txt`
   per source and `sources.lock.json`, which the log prints and which records
   the commit used per source (for an artifact source, the commit in its
   `source.json`). This repository's dataset names its repository
   (`task_repo`, `task_repo_type`) but not a commit; `combine.ts` sets
   `benchmark` and pins `task_repo_commit` on every row to this repository's
   checked-out commit. An artifact source must set `task_storage` and keeps
   its Azure Blob rows unpinned: each must name that container as `task_repo`,
   use `task_repo_type: azureblob`, a `.zip` `task_path` and the reader
   identity (`task_repo_client_id`, `task_repo_tenant_id`, `task_repo_auth_type`).
   It fails on any of these:
   - a missing artifact, or a `source.json` for another repository or without a full commit SHA;
   - a missing or empty dataset;
   - a row without `instance_id`, `image_tag` or a relative `task_path`;
   - a row whose `task_repo` is not its source's `repository` (or `task_storage`);
   - a duplicate `instance_id` across sources;
   - a task pinned to a commit other than its source's, or any pin on an Azure Blob task.
3. `release.sh` runs on the merged dataset. `check-release.ts` checks that
   this repository's commit is pushed and finds each git task's `task.toml` at its
   pinned commit (Azure Blob rows are checked for shape only), and `msbench-cli` publishes one `--split <split>=@<file>`
   per source. The `.txt` files only pass instance IDs to `msbench-cli`; the
   Registry stores just the split names and IDs.

The `azure-sdk` source currently tracks the `skaluvak-azurebench-setup`
branch. Switch `branch` and the resource `ref` to `main` once it merges.

Azure Blob prerequisites for `azure-sdk` (one-time, outside these pipelines):

- The `azurebench` container in storage account `azsdkprharbortasks`.
- Service connection `azurebench_storage_sc` (workload identity federation,
  managed identity `id-azsdkpr-harbor-tasks-publisher`, Storage Blob Data
  Contributor on the container), authorized for `azurebench-release`.
- The reader identity in `tasks.json` (`id-azsdkpr-harbor-tasks-reader`,
  Storage Blob Data Reader) with the federated credential MSBench workers use
  to download the ZIPs.

The GitHub repository resource uses the existing `Azure` GitHub service
connection in `azure-sdk/internal`. Its GitHub App installation must be able
to read `Azure/azure-sdk-pr`.

- `registry.json`: update `description`, `languages` and `lastUpdated` for the
  added tasks.
- The CES App must be installed for every source repository's owner.
  It is already installed on `Azure/azure-sdk-pr`.

To add a source, add an entry to `sources.json` (`split`, `repository`,
`branch`, `artifact`, `task_storage`) and, in `azurebench-release.yml`, a
matching repository resource and SDL `sourceRepositoriesToScan` entry, plus an
export stage that saves `dataset.jsonl` and `source.json` as that artifact and
a Validate `pipelineArtifact` input that downloads it to `$(artifactsDir)/<artifact>`.

## Run

1. Queue `azurebench-eval` with **Submit** unchecked. It only builds the agent
   package and publishes it in the `azurebench-eval` artifact; it does not
   contact MSBench.
2. To submit, check **Submit**. With `capi=ours`, also check **Allow agent and
   benchmark code to read our CAPI credentials**; without it the job fails
   before reading secrets. The run waits for completion, prints the run ID,
   and adds `results/events.jsonl` and `results/report.json` to the artifact.

`capi` picks the CAPI credentials. `CES_PROXY_BYPASS` is never used;
`run-eval.sh` always unsets it. `copilotModel` defaults to `auto`, which uses
the model verified for that option.

- `msbench` (default): sends no credentials. Because `CAPI_HMAC_KEY` is
  absent, `agent/runner.sh` uses the CES proxy with MSBench's `autodev-test`
  integration: the same endpoint, integration and `az` token scope MSBench
  generates for its built-in `msbench-default-index` (a custom runner skips
  that generation). No Key Vault. `auto` uses `sweagent-capi:claude-opus-4.5`.
- `ours`: loads our integration ID and HMAC key from `azurebench-kv` and sends
  them with `--encrypted-env GITHUB_COPILOT_INTEGRATION_ID CAPI_HMAC_KEY`. The
  agent calls CAPI directly. `auto` uses `sweagent-capi:claude-opus-5.5`.
  Confirm model access and billing with the integration owner.

`useRunIdentity` (on by default) gives the run our Azure identity (BYOI).
MSBench confirmed our identity is allowlisted, so BYOI needs no bypass and
works with either option. BYOI also sets `harbor.keepIdentityForRun=true`,
which keeps the identity logged in while agent and grading code run. MSBench
says this tag is temporary (until after November 2026); the Functions test
depends on it.

Status (local `msbench-cli` submissions, no bypass):

- `msbench` + BYOI: passed (run 2026112402239264, `claude-opus-4.5`).
- `ours` without BYOI: the agent reached CAPI with `claude-opus-5.5`
  (run 2026112582202760); deployment failed only for lack of an identity.
- `ours` + BYOI: fails before the agent starts. MSBench's "Mint GitHub App
  Token" step for the task checkout gets an empty `private-key` (runs
  2026112579687372, 2026112582191068). The earlier cache-image pull error is
  non-fatal. Needs MSBench to investigate.

Until MSBench fixes `ours` + BYOI, pipeline runs use the default `msbench`.

Models: `model` is the MSBench label; with our custom runner it does not
configure the endpoint. `copilotModel` is what the Copilot CLI agent actually
uses (`COPILOT_AGENT_MODEL` in `model.env`). If you override `auto` with
`ours`, use a model our integration can use (its CAPI `/models` list):
`claude-opus-5.5` is; `claude-opus-4.5` is not and fails with HTTP 400.

Encryption protects transport, not against the agent and benchmark code,
which can read the credentials and use the run identity. Use only approved,
least-privilege test credentials, identities and subscriptions; deployment
tests can create billable resources.

The Functions test passed (1/1) in a manual MSBench run from its original ADO
location.

Pipeline status (`azurebench` is still private):

- Eval pipeline runs first failed with "Benchmark selector 'azurebench@1.0.0'
  was not found": the pipeline identity's Editor binding had type
  `managed-identity`, but MSBench sees the WIF service connection as a service
  principal. We revoked that binding and granted Editor with
  `--principal-type service-principal`.
- After that, `azurebench-eval` with **Submit**, `capi=msbench` and BYOI
  passed: run 2026120100097240, Resolved 1/1.

## Making the benchmark public (planned)

`azurebench` stays private until the owners decide to open it. Then an Owner
runs:

```powershell
msbench-cli registry edit benchmark azurebench --public --backend ces-dev1
```

`--private` reverses it. Public gives every authenticated MSBench user
implicit Reader access (see and run). Runs then use the caller's own command,
agent and default CAPI; our CAPI secrets, Key Vault, ACR and run identity are
used only when a run requests them and the caller has access. Publishing and
edits still require Editor or Owner bindings, so keep the pipeline identity's
binding. The release pipeline's `--private` flag only matters when a benchmark
is first registered, so it does not change visibility later. Update the
release section above when the benchmark becomes public.

## Test the scripts locally

With Node supported by [`scripts/package.json`](../../scripts/package.json)
and bash on `PATH`, run from the repository root (the commands also work in
PowerShell):

```bash
npm ci --prefix scripts
npm --prefix scripts test -- src/azurebench/__tests__/pipeline.test.ts
npm --prefix scripts run typecheck
npm --prefix scripts run lint -- src/azurebench
```

The tests run the real scripts against a stub `msbench-cli` with dummy values;
the real MSBench CLI is not needed, and nothing is submitted or published.