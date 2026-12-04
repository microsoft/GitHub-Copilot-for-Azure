"""Run the AzureBench pipeline scripts against a stub msbench-cli.

python -m unittest discover -s pipelines/azurebench -p test_pipeline.py -v
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import yaml
from msbench.cli.arguments import parse_args


ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = Path(__file__).resolve().parent / "scripts"

# Records its arguments and CAPI environment, then writes a fully resolved report.
STUB = """#!/usr/bin/env bash
printf '%s\\n' "$@" > "$CAPTURE/args.txt"
printf '%s|%s|%s|%s|%s\\n' "${CES_PROXY_BYPASS:-}" "${CES_PROXY_FORCE:-}" "${CES_PROXY_INTEGRATION_ID:-}" "${CAPI_HMAC_KEY:-}" "${GITHUB_COPILOT_INTEGRATION_ID:-}" > "$CAPTURE/env.txt"
if [ "$1" = run ]; then
  echo '{"event": "run_started", "data": {"run_id": "123"}}' > "$RESULTS_DIR/events.jsonl"
  echo '{"requested_instance_count": 1, "summary": {"benchmarks_overview": {"b": {"totals": {"num_passed_cases": 1}}}}}' > "$RESULTS_DIR/report.json"
fi
"""


def load(name):
    return yaml.safe_load((ROOT / "pipelines" / name).read_text(encoding="utf-8"))


class ScriptTestCase(unittest.TestCase):
    def run_script(self, script, *args, **env):
        folder = Path(tempfile.mkdtemp())
        bin_dir = folder / "bin"
        bin_dir.mkdir()
        (bin_dir / "msbench-cli").write_text(STUB, encoding="utf-8", newline="\n")
        python = Path(sys.executable).as_posix()
        (bin_dir / "python3").write_text(f'#!/usr/bin/env bash\nexec "{python}" "$@"\n', encoding="utf-8", newline="\n")
        full = {**os.environ, "PATH": str(bin_dir) + os.pathsep + os.environ["PATH"], "CAPTURE": folder.as_posix(), **env}
        result = subprocess.run(
            ["bash", (SCRIPTS / script).as_posix(), *args], cwd=ROOT, env=full, capture_output=True, text=True
        )
        captured = folder / "args.txt"
        cli_args = captured.read_text(encoding="utf-8").splitlines() if captured.exists() else None
        seen = (folder / "env.txt").read_text(encoding="utf-8").strip() if captured.exists() else None
        return result, cli_args, seen


class EvalTests(ScriptTestCase):
    def eval(self, capi, use_identity, **env):
        results = Path(tempfile.mkdtemp()).as_posix()
        base = dict(
            BENCHMARK="azurebench@1.0.0", MODEL="label", BACKEND="ces-dev1", PACKAGE_DIR="package",
            RESULTS_DIR=results, CAPI=capi, USE_RUN_IDENTITY=use_identity, CES_PROXY_FORCE="true",
            CES_PROXY_INTEGRATION_ID="stray",
            RUN_IDENTITY_CLIENT_ID="client", RUN_IDENTITY_TENANT_ID="tenant", RUN_IDENTITY_SUBSCRIPTION_ID="sub",
        )
        return self.run_script("run-eval.sh", **{**base, **env})

    def test_yaml_is_opt_in_and_uses_our_service_connection(self):
        pipeline = load("azurebench-eval.yml")
        params = {p["name"]: p for p in pipeline["parameters"]}
        self.assertFalse(params["submit"]["default"])
        self.assertFalse(params["authorizeCapi"]["default"])
        self.assertEqual(params["capi"]["values"], ["msbench", "ours"])
        self.assertNotIn("serviceConnection", params)
        variables = {v["name"]: v["value"] for v in pipeline["variables"] if "name" in v}
        self.assertEqual(variables["serviceConnection"], "azurebench_sc")

    def test_msbench_uses_ces_proxy_without_bypass_or_credentials(self):
        result, args, seen = self.eval(
            "msbench", "True", CAPI_HMAC_KEY="stray", GITHUB_COPILOT_INTEGRATION_ID="stray", CES_PROXY_BYPASS="true"
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Resolved 1/1", result.stdout)
        parsed = parse_args(args)
        self.assertIsNone(parsed.encrypted_env)
        self.assertEqual(parsed.run_identity_client_id, "client")
        self.assertIn("harbor.keepIdentityForRun=true", args)
        self.assertEqual(seen, "||||")

    def test_run_id_is_exported_only_in_azure_pipelines(self):
        result, _, _ = self.eval("msbench", "False", TF_BUILD="")
        self.assertIn("Run ID: 123", result.stdout)
        self.assertNotIn("##vso", result.stdout)
        result, _, _ = self.eval("msbench", "False", TF_BUILD="True")
        self.assertIn("##vso[task.setvariable variable=RUN_ID;isOutput=true]123", result.stdout)
        self.assertIn("##vso[build.addbuildtag]msbench-run-123", result.stdout)
        steps = load("azurebench-eval.yml")["extends"]["parameters"]["stages"][0]["jobs"][0]["steps"]
        display = next(s for s in steps if s.get("displayName") == "Display run ID")
        self.assertIn("$(RunEval.RUN_ID)", display["script"])

    def test_ours_passes_secret_names_only_and_rejects_bad_input(self):
        good = dict(GITHUB_COPILOT_INTEGRATION_ID="test-id", CAPI_HMAC_KEY="test-key", CES_PROXY_BYPASS="true")
        for name, value in (("CAPI_HMAC_KEY", ""), ("GITHUB_COPILOT_INTEGRATION_ID", "$(azurebench-capi-id)")):
            result, args, _ = self.eval("ours", "False", **{**good, name: value})
            self.assertEqual(result.returncode, 2)
            self.assertIsNone(args)
        result, args, seen = self.eval("ours", "False", **good)
        self.assertEqual(result.returncode, 0, result.stderr)
        parsed = parse_args(args)
        self.assertEqual(parsed.encrypted_env, ["GITHUB_COPILOT_INTEGRATION_ID", "CAPI_HMAC_KEY"])
        self.assertIsNone(parsed.run_identity_client_id)
        self.assertNotIn("test-key", args)
        self.assertEqual(seen, "|||test-key|test-id")

    def test_ours_with_byoi_clears_bypass_and_passes_credentials(self):
        good = dict(GITHUB_COPILOT_INTEGRATION_ID="test-id", CAPI_HMAC_KEY="test-key", CES_PROXY_BYPASS="true")
        result, args, seen = self.eval("ours", "True", **good)
        self.assertEqual(result.returncode, 0, result.stderr)
        parsed = parse_args(args)
        self.assertEqual(parsed.encrypted_env, ["GITHUB_COPILOT_INTEGRATION_ID", "CAPI_HMAC_KEY"])
        self.assertEqual(parsed.run_identity_client_id, "client")
        self.assertEqual(parsed.run_identity_tenant_id, "tenant")
        self.assertEqual(parsed.run_identity_subscription_id, "sub")
        self.assertIn("harbor.keepIdentityForRun=true", args)
        self.assertNotIn("test-key", args)
        self.assertNotIn("test-id", args)
        self.assertEqual(seen, "|||test-key|test-id")

        result, args, _ = self.eval("ours", "True", **{**good, "RUN_IDENTITY_CLIENT_ID": ""})
        self.assertEqual(result.returncode, 2)
        self.assertIsNone(args)


class EvalScriptTests(unittest.TestCase):
    """Run scripts/eval.sh with stub pip and agent generator, without submitting."""

    def run_eval(self, **env):
        folder = Path(tempfile.mkdtemp())
        bin_dir = folder / "bin"
        bin_dir.mkdir()
        (bin_dir / "python").write_text('#!/usr/bin/env bash\necho "$*" >> "$CAPTURE/pip.txt"\n', encoding="utf-8", newline="\n")
        (bin_dir / "msbench-agent-github-copilot-cli").write_text(
            '#!/usr/bin/env bash\nmkdir -p "$3/agent"\n'
            'for f in agent-downloader.sh entry.sh agent_profile.yml setup.sh; do touch "$3/agent/$f"; done\n',
            encoding="utf-8", newline="\n",
        )
        base = dict(
            BENCHMARK="azurebench@1.0.0", MODEL="label", BACKEND="ces-dev1", CAPI="msbench", COPILOT_MODEL="auto",
            USE_RUN_IDENTITY="True", SUBMIT="False", AUTHORIZE_CAPI="False", OUTPUT_DIR=(folder / "out").as_posix(),
        )
        full = {**os.environ, "PATH": str(bin_dir) + os.pathsep + os.environ["PATH"], "CAPTURE": folder.as_posix(), **base, **env}
        result = subprocess.run(["bash", (SCRIPTS / "eval.sh").as_posix()], cwd=ROOT, env=full, capture_output=True, text=True)
        model = folder / "out/agent-package/model.env"
        return result, model.read_text(encoding="utf-8").strip() if model.exists() else None

    def test_auto_model_follows_capi_and_build_only_skips_submit(self):
        for capi, expected in (("msbench", "claude-opus-4.5"), ("ours", "claude-opus-5.5")):
            result, model = self.run_eval(CAPI=capi)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f"sweagent-capi:{expected}'", model)
            self.assertIn("built the agent package only", result.stdout)
        result, model = self.run_eval(COPILOT_MODEL="sweagent-capi:other")
        self.assertIn("sweagent-capi:other'", model)

    def test_ours_submit_requires_authorization_before_building(self):
        result, model = self.run_eval(CAPI="ours", SUBMIT="True")
        self.assertEqual(result.returncode, 2)
        self.assertIn("AUTHORIZE_CAPI", result.stderr)
        self.assertIsNone(model)


class ReleaseTests(ScriptTestCase):
    def release(self, mode, dataset="benchmarks/azurebench/dataset.jsonl"):
        return self.run_script(
            "release.sh", mode, BENCHMARK="azurebench", VERSION="1.0.0",
            METADATA="benchmarks/azurebench/registry.json", DATASET=dataset, PRIVATE="True", BACKEND="ces-dev1",
            SOURCE_REPOSITORY="https://github.com/microsoft/GitHub-Copilot-for-Azure", SOURCE_COMMIT="a" * 40,
        )

    def test_yaml_uses_our_service_connection(self):
        pipeline = load("azurebench-release.yml")
        self.assertEqual([p["name"] for p in pipeline["parameters"]], ["about"])
        self.assertEqual(pipeline["parameters"][0]["values"], ["combined"])
        variables = {v["name"]: v["value"] for v in pipeline["variables"] if "name" in v}
        self.assertEqual(variables["serviceConnection"], "azurebench_sc")

    def test_every_branch_publishes_after_successful_validation_with_auto_version(self):
        stages = load("azurebench-release.yml")["extends"]["parameters"]["stages"]
        self.assertEqual([stage["stage"] for stage in stages], ["Validate", "Publish"])
        publish = stages[1]
        self.assertEqual(publish["dependsOn"], "Validate")
        self.assertEqual(publish["condition"], "succeeded()")
        self.assertEqual(publish["jobs"][0]["environment"], "azurebench-release")
        steps = [stages[0]["jobs"][0]["steps"], publish["jobs"][0]["strategy"]["runOnce"]["deploy"]["steps"]]
        for stage_steps in steps:
            self.assertIn({"template": "/pipelines/azurebench/combine-sources.yml@self"}, stage_steps)
        self.assertEqual([s[-1]["env"]["VERSION"] for s in steps], ["auto", "auto"])
        self.assertEqual([s[-1]["inputs"]["arguments"] for s in steps], ["validate", "publish"])

    def test_validate_and_publish_arguments(self):
        result, args, _ = self.release("validate")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(args[:4], ["registry", "add", "benchmark", "azurebench@1.0.0"])
        self.assertIn("--validate-only", args)
        self.assertIn("--private", args)
        self.assertNotIn("--management-mode", args)
        result, args, _ = self.release("publish")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("--validate-only", args)
        self.assertEqual(args[args.index("--management-mode") + 1], "self")
        result, args, _ = self.run_script(
            "release.sh", "validate", BENCHMARK="azurebench", VERSION="auto", BUILD_BUILDID="4242",
            METADATA="benchmarks/azurebench/registry.json", DATASET="benchmarks/azurebench/dataset.jsonl",
            PRIVATE="True", BACKEND="ces-dev1", SOURCE_REPOSITORY="https://github.com/microsoft/GitHub-Copilot-for-Azure",
            SOURCE_COMMIT="a" * 40,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(args[3], "azurebench@1.0.4242")
        result, args, _ = self.release("upload")
        self.assertEqual(result.returncode, 2)
        self.assertIsNone(args)

    def test_unpushed_pin_stops_before_msbench(self):
        row = json.loads((ROOT / "benchmarks/azurebench/dataset.jsonl").read_text(encoding="utf-8").splitlines()[0])
        row["task_repo_commit"] = "0" * 40
        dataset = Path(tempfile.mkdtemp()) / "dataset.jsonl"
        dataset.write_text(json.dumps(row) + "\n", encoding="utf-8")
        result, args, _ = self.release("validate", dataset.as_posix())
        self.assertEqual(result.returncode, 1)
        self.assertIn("is not pushed", result.stdout)
        self.assertIsNone(args)


class CombineTests(ScriptTestCase):
    """Merge this repository's dataset with a temporary external source, then validate it."""

    REPO = "https://github.com/Azure/azure-sdk-pr"

    def make_source(self, task_toml=True):
        folder = Path(tempfile.mkdtemp())
        source = folder / "azure-sdk-pr"
        task = source / "evals/storage"
        task.mkdir(parents=True)
        if task_toml:
            (task / "task.toml").write_text("version = '1.0'\n", encoding="utf-8")
        row = {"instance_id": "storage", "image_tag": "img:1", "task_style": "harbor-native", "task_path": "evals/storage"}
        (source / "dataset.jsonl").write_text(json.dumps(row) + "\n", encoding="utf-8")
        git = ["git", "-C", str(source), "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false"]
        subprocess.run(["git", "init", "-q", str(source)], check=True)
        subprocess.run([*git, "add", "."], check=True)
        subprocess.run([*git, "commit", "-qm", "tasks"], check=True)
        commit = subprocess.run([*git, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        return folder, commit

    def combine(self, folder, **override):
        external = {"split": "azure-sdk", "repository": self.REPO, "branch": "main", "checkout": "azure-sdk-pr",
                    "dataset": "dataset.jsonl", **override}
        config = {"benchmark": "azurebench", "sources": [
            {"split": "azure-skills", "dataset": "benchmarks/azurebench/dataset.jsonl"}, external]}
        (folder / "sources.json").write_text(json.dumps(config), encoding="utf-8")
        output = folder / "out"
        result = subprocess.run(
            [sys.executable, str(SCRIPTS / "combine.py"), str(folder / "sources.json"), str(folder), str(output)],
            cwd=ROOT, capture_output=True, text=True,
        )
        return result, output

    def release(self, output):
        return self.run_script(
            "release.sh", "validate", BENCHMARK="azurebench", VERSION="1.1.0",
            METADATA="benchmarks/azurebench/registry.json", DATASET=(output / "dataset.jsonl").as_posix(),
            SPLITS_DIR=(output / "splits").as_posix(), SOURCES_LOCK=(output / "sources.lock.json").as_posix(),
            PRIVATE="True", BACKEND="ces-dev1", SOURCE_REPOSITORY="https://github.com/microsoft/GitHub-Copilot-for-Azure",
            SOURCE_COMMIT="a" * 40,
        )

    def test_merges_pins_and_publishes_one_split_per_source(self):
        folder, commit = self.make_source()
        result, output = self.combine(folder)
        self.assertEqual(result.returncode, 0, result.stdout)
        lock = json.loads((output / "sources.lock.json").read_text(encoding="utf-8"))
        self.assertEqual((lock["sources"][1]["branch"], lock["sources"][1]["commit"]), ("main", commit))
        rows = [json.loads(line) for line in (output / "dataset.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([r["instance_id"] for r in rows], ["function_deployment_skill", "storage"])
        self.assertEqual({r["benchmark"] for r in rows}, {"azurebench"})
        self.assertEqual(rows[1]["task_repo"], self.REPO)
        self.assertEqual(rows[1]["task_repo_commit"], commit)
        self.assertEqual((output / "splits/azure-sdk.txt").read_text(encoding="utf-8"), "storage\n")

        result, args, _ = self.release(output)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        splits = [args[i + 1] for i, a in enumerate(args) if a == "--split"]
        self.assertEqual([s.split("=")[0] for s in splits], ["azure-sdk", "azure-skills"])
        self.assertTrue(all("=@" in s for s in splits))

    def test_missing_external_task_stops_before_msbench(self):
        folder, _ = self.make_source(task_toml=False)
        result, output = self.combine(folder)
        self.assertEqual(result.returncode, 0, result.stdout)
        result, args, _ = self.release(output)
        self.assertEqual(result.returncode, 1)
        self.assertIn("task.toml not found", result.stdout)
        self.assertIsNone(args)

    def test_rejects_invalid_or_duplicate_sources(self):
        folder, _ = self.make_source()
        for override, message in (
            ({"branch": ""}, "branch is required"),
            ({"checkout": "missing"}, "is not a git checkout"),
            ({"dataset": "../dataset.jsonl"}, "relative path"),
            ({"split": "azure-skills"}, "split names must be unique"),
        ):
            result, output = self.combine(folder, **override)
            self.assertEqual(result.returncode, 1, override)
            self.assertIn(message, result.stdout)
            self.assertFalse((output / "dataset.jsonl").exists())
        dataset = folder / "azure-sdk-pr/dataset.jsonl"
        dataset.write_text(dataset.read_text(encoding="utf-8").replace('"storage"', '"function_deployment_skill"', 1), encoding="utf-8")
        result, _ = self.combine(folder)
        self.assertIn("is in both azure-skills and azure-sdk", result.stdout)

    def test_release_always_combines_the_checked_in_sources(self):
        config = json.loads((ROOT / "benchmarks/azurebench/sources.json").read_text(encoding="utf-8"))
        self.assertEqual([s["split"] for s in config["sources"]], ["azure-skills", "azure-sdk"])
        sdk_source = config["sources"][1]
        self.assertEqual(sdk_source["dataset"], "sdk-agentic-evaluations/Evaluations/azurebench/dataset.jsonl")
        pipeline = load("azurebench-release.yml")
        resource = next(r for r in pipeline["resources"]["repositories"] if r["repository"] == "azure_sdk")
        self.assertEqual(resource["endpoint"], "Azure")
        self.assertEqual(resource["ref"], "refs/heads/" + sdk_source["branch"])

    def test_every_checked_out_repository_is_declared_for_1es_sdl(self):
        pipeline = load("azurebench-release.yml")
        checked_out = {r["repository"] for r in pipeline["resources"]["repositories"]} - {"1ESPipelineTemplates"}
        scan = pipeline["extends"]["parameters"]["sdl"]["sourceRepositoriesToScan"]
        declared = {r["repository"] for key in ("include", "exclude") for r in scan.get(key, [])}
        self.assertEqual(checked_out, declared)


class RunnerTests(unittest.TestCase):
    """Run agent/runner.sh with stub agent files and a stub az."""

    def run_runner(self, **env):
        folder = Path(tempfile.mkdtemp())
        agent = folder / "agent"
        shutil.copytree(ROOT / "pipelines/azurebench/agent", agent)
        (agent / "activate-copilot.sh").write_text("", encoding="utf-8", newline="\n")
        (agent / "runner-base.sh").write_text(
            'printf "%s|%s|%s|%s\\n" "$COPILOT_API_URL" "$GITHUB_COPILOT_INTEGRATION_ID"'
            ' "${GITHUB_COPILOT_API_TOKEN:-}" "$COPILOT_AGENT_MODEL" > "$CAPTURE"\n',
            encoding="utf-8", newline="\n",
        )
        (agent / "model.env").write_text("export COPILOT_AGENT_MODEL='m'\n", encoding="utf-8", newline="\n")
        bin_dir = folder / "bin"
        bin_dir.mkdir()
        (bin_dir / "az").write_text('#!/usr/bin/env bash\necho "$*" > "$AZ_ARGS"\necho proxy-token\n', encoding="utf-8", newline="\n")
        capture, az_args = folder / "env.txt", folder / "az.txt"
        clean = {k: v for k, v in os.environ.items() if not k.startswith(("COPILOT_", "GITHUB_COPILOT_", "CAPI_"))}
        full = {
            **clean, "PATH": str(bin_dir) + os.pathsep + os.environ["PATH"], "AGENT_DIR": agent.as_posix(),
            "CAPTURE": capture.as_posix(), "AZ_ARGS": az_args.as_posix(), **env,
        }
        result = subprocess.run(["bash", (agent / "runner.sh").as_posix()], env=full, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        az = az_args.read_text(encoding="utf-8").strip() if az_args.exists() else None
        return capture.read_text(encoding="utf-8").strip(), az

    def test_without_our_key_uses_ces_proxy_autodev_test(self):
        seen, az = self.run_runner()
        self.assertEqual(seen, "https://ces-dev1.azurewebsites.net/api/copilot|autodev-test|proxy-token|m")
        self.assertIn("api://17b0ad65-ed36-4194-bb27-059c567bc41f/.default", az)

    def test_with_our_key_calls_capi_directly(self):
        seen, az = self.run_runner(CAPI_HMAC_KEY="test-key", GITHUB_COPILOT_INTEGRATION_ID="test-id")
        self.assertEqual(seen, "|test-id||m")
        self.assertIsNone(az)


if __name__ == "__main__":
    unittest.main()