# Harbor early-terminate hooks

The custom Vally executor stops an agent early when a stimulus's `earlyTerminate`
tag matches (see `tests/vally/tag-helpers.ts`). Exported Harbor tasks do not run
that executor, so `tests/vally/harbor-export.ts` turns the tag into test-only
Copilot CLI and Claude Code hooks for each task.

## Supported conditions

| Condition | Hook event | Behavior |
|---|---|---|
| `skill-call` | `PostToolUse` | Stops after the `skill`/`Skill` tool loads the named skill. Claude Code names such as `azure:<skill>` also match. |
| `tool-call-count` | `PreToolUse` | Stops on the call that would exceed `count`, matching the executor's `> count` check. |
| `tool-call-match` | `PreToolUse` | Stops when the tool name and serialized arguments match. |
| `tool-call-result` | `PostToolUse` | Stops after a matching tool call returns a result. `argsPattern` is optional. |

`assistant-message-match` has no per-message hook. Such conditions are listed
under `unsupported` in `conditions.json` and are not enforced. A stimulus whose
conditions are all unsupported gets no hooks.

Patterns use the same inline-flag syntax as the executor, for example `(?i)...`.
Tool names and arguments come from the harness payload. Copilot CLI and Claude
Code use different tool names (for example `bash` and `Bash`), so write
`toolPattern` for the harness that will run the task.

## Task layout

Only tasks with at least one supported condition get the hooks. The exporter
writes them to the task's Docker build context:

```text
<task>/environment/
  Dockerfile                          # ends with COPY ["vally-hooks/", "/opt/vally/hooks/"]
  vally-hooks/
    copilot-hooks.json                # Copilot CLI hook manifest fragment
    claude-hooks.json                 # Claude Code hook manifest fragment
    early-terminate/conditions.json   # { stimulus, conditions, unsupported }
    scripts/early-terminate.mjs       # dependency-free Node script
```

The `COPY` places the same tree at `/opt/vally/hooks/` in the image. The
hook manifests use the same formats as the production `hooks/copilot-hooks.json`
and `hooks/claude-hooks.json`. `PreToolUse` is always registered so tool calls
are denied after any match; `PostToolUse` appears only if a condition needs it.
Commands use absolute paths (`node /opt/vally/hooks/scripts/early-terminate.mjs`),
so they do not depend on `PLUGIN_ROOT` or `CLAUDE_PLUGIN_ROOT`.

### Runtime contract

To enable early termination, the runtime should:

1. Check whether `/opt/vally/hooks/` exists. If it doesn't, run the task as usual.
2. Merge the event registrations from the harness's manifest
   (`copilot-hooks.json` or `claude-hooks.json`) into the production hooks,
   appending them after the production registrations for each event.
3. Run the agent. Node must be on `PATH`; the exported images install it.

[`tests/vally/harbor-hooks/merge-hooks.mjs`](../tests/vally/harbor-hooks/merge-hooks.mjs)
does step 2 for a built plugin directory, such as `output/azure-skills`. It
appends the registrations to `hooks.json`, `com.github.copilot/hooks/hooks.json`,
`hooks/copilot-hooks.json` and `hooks/claude-hooks.json`, skipping any that
don't exist. Each original is backed up as `<file>.pre-vally-hooks`. Running
the script again starts from the backups, so hooks are never added twice.
Exit codes: `0` success, `1` merge failed, `2` usage error.

```bash
# In the task container: merge the installed hooks in place.
node merge-hooks.mjs --hooks-dir /opt/vally/hooks --plugin-output <plugin-dir>
# Locally: copy an exported task's hooks into output/ and point the commands there.
node tests/vally/harbor-hooks/merge-hooks.mjs --task harbor/<skill>/<task>
# Undo either merge.
node tests/vally/harbor-hooks/merge-hooks.mjs --restore --plugin-output <plugin-dir>
```

The same commands work in PowerShell.

## How the hook stops the agent

When a condition matches, the script:

- prints `{"continue": false, "stopReason": "..."}`. Claude Code documents this
  for tool hooks. Copilot CLI ignores it; its runtime has no way for a hook to
  end the session;
- adds a stop hint telling the model the evaluation is complete and it must not
  call more tools. On `PostToolUse` the hint is `additionalContext`, which
  Copilot CLI appends to the tool result. On `PreToolUse` the tool call is denied
  (`hookSpecificOutput.permissionDecision: "deny"`, and for Copilot CLI also the
  top-level `permissionDecision`), with the hint as the reason;
- records the match in the session's state directory. From then on, every
  hook returns the hint and every `PreToolUse` is denied, so the run stays
  bounded even if the model ignores the hint;
- writes `early-terminate.json` with the reason, harness, event, tool name and
  timestamp to `$VALLY_EARLY_TERMINATE_LOG_DIR` (default `/logs/agent`).

The script always exits `0`. A missing or invalid conditions file fails open,
so a broken hook cannot fail a task.

With Copilot CLI, the agent therefore ends its own turn after the hint, which
costs one short model turn. In a local `skill-call` test the run ended after
the skill call with 2 turns and about 61K tokens, compared with 6 turns and about
345K tokens when tool calls were only denied.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `VALLY_EARLY_TERMINATE_CONDITIONS` | `../early-terminate/conditions.json` relative to the script | Conditions file |
| `VALLY_EARLY_TERMINATE_STATE_DIR` | `/tmp/vally-early-terminate` | Per-session tool-call counter and termination state |
| `VALLY_EARLY_TERMINATE_LOG_DIR` | `/logs/agent` | Location of the `early-terminate.json` marker |

## Testing locally

From `tests/`, run the unit tests:

```bash
npx vitest run vally/__tests__/harbor-export.test.ts vally/__tests__/early-terminate-hook.test.ts
```

To try the hook script by hand, pipe a payload into it from the repository root:

```bash
echo '{"sessionId":"s1","toolName":"skill","toolArgs":{"skill":"azure-prepare"}}' |
  VALLY_EARLY_TERMINATE_CONDITIONS=/path/to/conditions.json \
  node tests/vally/harbor-hooks/early-terminate.mjs --harness copilot --event post
```

```powershell
'{"sessionId":"s1","toolName":"skill","toolArgs":{"skill":"azure-prepare"}}' |
  & { $env:VALLY_EARLY_TERMINATE_CONDITIONS = "C:\path\to\conditions.json"; node tests/vally/harbor-hooks/early-terminate.mjs --harness copilot --event post }
```
