"""Offline tests for the Foundry Bash capacity ranker."""

import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest


SCRIPT = (
    Path(__file__).resolve().parents[3]
    / "plugins" / "azure-skills" / "skills" / "microsoft-foundry"
    / "models" / "deploy-model" / "capacity" / "scripts" / "discover_and_rank.sh"
)

MOCK_CLI = r"""
az() {
  printf '%s\n' "$*" >> azure-calls
  case "$1 $2" in
    'account show') printf '%s\n' 'test-subscription' ;;
    'rest --method')
      case "$5" in
        */modelCapacities) printf '%s\n' "$TEST_CAPACITY" ;;
        */accounts) printf '%s\n' "$TEST_PROJECTS" ;;
        *) return 99 ;;
      esac ;;
    'cognitiveservices usage')
      case "$5" in
        eastus|westus|centralus) printf '%s\n' "$TEST_USAGE" ;;
        *) printf '%s\n' '[]' ;;
      esac ;;
    *) return 99 ;;
  esac
}
source "$@"
"""


def capacity(region, amount, sku="GlobalStandard"):
    return {
        "location": region,
        "properties": {"skuName": sku, "availableCapacity": amount},
    }


class DiscoverAndRankTests(unittest.TestCase):
    def run_ranker(self, *minimum, model="o3-mini", version="2025-01-31"):
        sample = 'Research "North" \\ Lab'
        env = {
            **os.environ,
            "TEST_CAPACITY": json.dumps({"value": [
                capacity("northcentralus", 900),
                capacity("westus", 350),
                capacity("eastus", 200),
                capacity("eastus", 100),
                capacity("eastus", 999, "Standard"),
                capacity("centralus", 50),
                capacity("southcentralus", 0),
            ]}),
            "TEST_PROJECTS": json.dumps([
                {"location": "eastus", "name": sample},
                {"location": "eastus", "name": "Second project"},
            ]),
            "TEST_USAGE": json.dumps([{
                "name": {"value": f"OpenAI.GlobalStandard.{model}"},
                "limit": 150,
                "currentValue": 50,
            }]),
        }
        bash = shutil.which("bash")
        self.assertIsNotNone(bash, "Bash is required for the capacity ranker tests")
        with TemporaryDirectory() as workdir:
            result = subprocess.run(
                [bash, "-c", MOCK_CLI, "ranker-test", SCRIPT.as_posix(), model, version, *minimum],
                cwd=workdir, env=env, capture_output=True, text=True, timeout=30,
            )
            call_log = Path(workdir) / "azure-calls"
            calls = call_log.read_text().splitlines() if call_log.exists() else []
        return result, calls

    def test_ranks_and_displays_literal_input_data(self):
        model = 'demo "preview"'
        version = "editor's edition"
        result, calls = self.run_ranker("0200", model=model, version=version)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(
            lines[0], f"Model: {model} v{version} | SKU: GlobalStandard | Min Capacity: 200K TPM"
        )
        self.assertEqual(
            lines[1], "Regions with capacity: 4 | Meets target: 3 | With quota: 2 | With projects: 1"
        )
        self.assertEqual(
            [row.split(maxsplit=1)[0] for row in lines[5:]],
            ["eastus", "westus", "northcentralus", "centralus"],
        )
        self.assertEqual(
            lines[5].split(maxsplit=5), [
                "eastus", "200K..........", "YES", "100K", "2", 'Research "North" \\ Lab',
            ],
        )
        self.assertIn(f"modelName={model} modelVersion={version}", calls[1])

    def test_defaults_to_zero_when_minimum_is_omitted(self):
        result, _ = self.run_ranker()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Min Capacity: 0K TPM", result.stdout)
        self.assertIn("Meets target: 4", result.stdout)

    def test_rejects_invalid_minimum_before_invoking_azure(self):
        for minimum in ("-1", "1.5", "invalid", ""):
            with self.subTest(minimum=minimum):
                result, calls = self.run_ranker(minimum)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("min-capacity must be a nonnegative integer", result.stderr)
                self.assertEqual(calls, [])
