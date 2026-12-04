# AzureBench

Harbor-native tasks published to the MSBench Registry as `azurebench`.

- `tasks/function_deployment_skill/`: the Azure Functions deployment task. It
  is a byte-identical copy of the proven pilot task from the ADO
  `msbench-benchmarks` repo (commit `38efd549`), except `tests/test.sh` is
  marked executable.
- `dataset.jsonl`: one row per task, with `task_repo`, `task_repo_type` and
  `task_path`. It has no `task_repo_commit`: the release pipeline pins every
  row to the commit it releases from.
- `sources.json`: the datasets combined into each release, one split per source.
- `registry.json`: Registry metadata.

## Change a task or add one

Commit and push the task files and the `dataset.jsonl` row, then release from
that branch. A commit can't contain its own ID, so the commit is pinned at
release time rather than stored here.

MSBench checks out tasks from GitHub with the CES App, which must be installed
on this repository. The release commit must be pushed to this repository.

Publish with [`pipelines/azurebench-release.yml`](../../pipelines/azurebench-release.yml)
and run with [`pipelines/azurebench-eval.yml`](../../pipelines/azurebench-eval.yml).
See [the pipeline README](../../pipelines/azurebench/README.md).