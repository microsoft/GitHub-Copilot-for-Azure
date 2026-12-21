# Azure Skill Gate Hook (prototype)

A `PreToolUse` hook in `azure-skills` that makes the agent load an Azure skill before it calls an Azure MCP tool whose namespace overlaps that skill. It targets a routing failure that description wording can't fix: when a tool such as `azurebackup`, `policy` or `quota` matches the request, the agent calls it directly and never loads the skill.

## How it works

On every tool call, [`skill-gate.sh`](../plugins/azure-skills/hooks/scripts/skill-gate.sh) (or [`skill-gate.ps1`](../plugins/azure-skills/hooks/scripts/skill-gate.ps1) on Windows) reads the hook payload from stdin and:

1. **Records skill loads.** A `skill`/`Skill` call, or a read of `skills/<name>/SKILL.md`, adds `skill:<name>` to a per-session state file.
2. **Finds the Azure MCP namespace.** It strips `azure-`, `mcp__plugin_azure_azure__` or `mcp_azure_mcp_`, then takes the text before the first `_`. Both forms match: `azure-storage` (namespace tool) and `storage_blob_get` (direct command).
3. **Looks up the namespace** in [`skill-gate-rules.txt`](../plugins/azure-skills/hooks/scripts/skill-gate-rules.txt).
4. **Denies** the call if the namespace has a rule and none of its skills is loaded. The reason names the skills to load. The agent then loads one and retries, and the retry passes.

Every other case returns `{}`, which means no decision. The hook never returns `allow`, so it can't bypass the client's own permission checks. It fails open: a missing session ID, unreadable input or missing rules file never blocks anything.

| Setting | Values |
|---|---|
| `AZURE_SKILL_GATE` | `strict` (default): deny until a mapped skill loads. `once`: deny the first call per namespace per session, then allow. `off`: never deny. |
| `AZURE_SKILL_GATE_STATE_DIR` | State directory. Default `$TMPDIR/azure-skill-gate`, one `<session>.txt` per session. |

Registration is through plugin-local hook fragments, which the build merges into the shared manifests:

- [`copilot-hooks.json`](../plugins/azure-skills/hooks/copilot-hooks.json): `PreToolUse` for Copilot CLI and VS Code. It runs on every tool call, which is about 10 ms with bash but more with Windows PowerShell startup.
- [`claude-hooks.json`](../plugins/azure-skills/hooks/claude-hooks.json): `PreToolUse` with matcher `Skill|Read|mcp__plugin_azure_azure__.*`.
- Cursor isn't wired yet. Its `beforeMCPExecution` event uses a different payload and output shape.

## Adding a rule

Add one line to `skill-gate-rules.txt`:

```text
<namespace> <skill>[,<skill>...]
```

- `<namespace>` is the Azure MCP tool namespace, such as `storage`, `quota` or `azurebackup`.
- A call is allowed once **any** listed skill is loaded. List every skill whose workflow legitimately uses the namespace. Otherwise a correctly routed agent gets blocked when it uses that tool on its own skill's work.
- **Order matters.** The deny reason lists the skills in rule order, and the agent tends to load the first one. Put the most specific owner first.
- Keep the map narrow. Leave generic tools ungated: `subscription_list`, `group_list`, `documentation`, `get_azure_bestpractices`, `extension_*`. Lines with characters outside `a-z0-9-_,` are ignored.
- Add a case to [`skill-gate.test.ts`](../tests/hooks/__tests__/skill-gate.test.ts) if the rule needs new parsing behavior. The tests run both scripts: `cd tests && npx vitest run hooks/__tests__/skill-gate.test.ts`.

## Verifying the effect

Local evals load the built plugin (`builtinPluginDirectories`), so the gate is active in every eval run unless `AZURE_SKILL_GATE=off`. To verify a rule, run the routing tests of the skills it maps with the gate `off` and `strict`, then compare the tests in the table below. These are the tests where, in a 5-run baseline, the agent called a gated namespace before loading the expected skill. Each run also covers the other routing tests in the same suites, which is a quick check for regressions.

```bash
# from tests/, after npm run build at the repo root
specs="--eval-spec ../evals/azure-skills/azure-compliance/description-routing.eval.yaml
  --eval-spec ../evals/azure-skills/azure-enterprise-infra-planner/eval.yaml
  --eval-spec ../evals/azure-skills/azure-storage/description-routing.eval.yaml
  --eval-spec ../evals/azure-skills/azure-resource-lookup/eval.yaml
  --eval-spec ../evals/azure-skills/microsoft-foundry/description-routing.eval.yaml
  --eval-spec ../evals/azure-skills/microsoft-foundry/invocation.eval.yaml
  --eval-spec ../evals/azure-skills/azure-kubernetes/description-routing.eval.yaml"
AZURE_SKILL_GATE=off    npm run test:vally -- $specs --tag area=routing --runs 5 --workers 8
AZURE_SKILL_GATE=strict npm run test:vally -- $specs --tag area=routing --runs 5 --workers 8
```

```powershell
# from tests/, after npm run build at the repo root
$specs = @('azure-compliance/description-routing.eval.yaml', 'azure-enterprise-infra-planner/eval.yaml',
  'azure-storage/description-routing.eval.yaml', 'azure-resource-lookup/eval.yaml',
  'microsoft-foundry/description-routing.eval.yaml', 'microsoft-foundry/invocation.eval.yaml',
  'azure-kubernetes/description-routing.eval.yaml') | ForEach-Object { '--eval-spec', "../evals/azure-skills/$_" }
$env:AZURE_SKILL_GATE = 'off';    npm run test:vally -- @specs --tag area=routing --runs 5 --workers 8
$env:AZURE_SKILL_GATE = 'strict'; npm run test:vally -- @specs --tag area=routing --runs 5 --workers 8
```

Prototype result (5 runs each, 2026-12-21):

| Skill | Test | Namespace | Off | Strict | Skill loaded after deny |
|---|---|---|---:|---:|---|
| azure-compliance | policy non-compliance report | `policy` | 0/5 | 5/5 | azure-compliance |
| azure-enterprise-infra-planner | Azure Backup long-term retention | `azurebackup` | 0/5 | 3/5 | infra-planner ×3, azure-reliability ×2 |
| azure-storage | list and download live blobs | `storage` | 3/5 | 5/5 | azure-storage |
| microsoft-foundry | region capacity for model deployment | `quota` | 3/5 | 5/5 | microsoft-foundry |
| microsoft-foundry | discover model capacity across regions | `quota` | 3/5 | 5/5 | microsoft-foundry |
| microsoft-foundry | compare regional TPM capacity | `quota` | 4/5 | 4/5 | azure-quotas ×1 |
| azure-resource-lookup | find unhealthy or degraded resources | `resourcehealth` | 0/5 | 1/5 | azure-diagnostics ×4 |
| azure-kubernetes | turn on cluster monitoring | `aks` | 5/5 | 5/5 | not triggered |
| **Total** | | | **18/40** | **33/40** | |

**Remaining misses come from the rule lists, not from the gate:**
- **Wrong skill after a deny:** the agent picked another listed skill. azure-diagnostics comes first in the `resourcehealth` rule, and that test's expected owner is arguably ambiguous. azure-reliability is listed for `azurebackup`.
- **Fix:** reorder or narrow the rule.

Before adopting the gate, rerun the full routing set with the gate on, then off. Look for:
- **Boundary tests** that now load a disallowed skill after a deny.
- **Deny counts** on tests that already passed. These mean a correctly routed agent was blocked.

## Known limits

- **Eval comparisons:** routing scores are only comparable within the same gate setting, so set `AZURE_SKILL_GATE` explicitly when comparing runs.
- **Unmapped namespaces:** not covered yet.
  - Examples: `azureterraform` (Recovery Services vault test) and `compute` (unattached disks test).
  - Mapping them needs a broad skill list, because many skills use them.
- **Direct-command collisions:** unprefixed names are gated only in `<namespace>_<command>` form. A non-Azure tool whose name starts with a mapped namespace plus `_` would also be gated.
