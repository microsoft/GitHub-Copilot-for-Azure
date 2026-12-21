#!/usr/bin/env bash
# Azure skill gate: PreToolUse hook for Azure Copilot Skills.
#
# Denies an Azure MCP tool call when its namespace overlaps an Azure skill (see
# skill-gate-rules.txt) and none of the mapped skills has been loaded in the
# current session. The denial reason tells the agent which skill to load, so it
# loads the skill and retries. Skill loads are recorded from this same hook:
# "skill"/"Skill" tool calls and reads of skills/<name>/SKILL.md.
#
# Usage: skill-gate.sh [--rules <file>]
#   Reads the hook payload (JSON) from stdin and writes a decision to stdout:
#     {}                      no decision; the call proceeds normally
#     {"permissionDecision":"deny",...}  the call is blocked
#   It never emits "allow", so it can't bypass the client's own permission checks.
#
# Environment:
#   AZURE_SKILL_GATE            strict (default): deny until a mapped skill loads
#                               once: deny the first call per namespace, then allow
#                               off: never deny
#   AZURE_SKILL_GATE_STATE_DIR  where per-session state is kept
#                               (default: ${TMPDIR:-/tmp}/azure-skill-gate)
#
# Exit codes: 0 = decision written (including fail-open on unreadable input);
#             2 = usage/argument error
#
# Payload fields read:
#   Copilot CLI / SDK: toolName, sessionId, toolArgs
#   Claude Code / VS Code: tool_name, session_id, tool_input
# Tool name prefixes stripped before matching: azure-, mcp__plugin_azure_azure__,
# mcp_azure_mcp_. Unprefixed names are gated only in "<namespace>_<command>" form.

set -u

script_dir=$(cd "$(dirname "$0")" && pwd)
rules_file="$script_dir/skill-gate-rules.txt"

while [ "$#" -gt 0 ]; do
    case "$1" in
        --rules)
            if [ "$#" -lt 2 ]; then
                printf '%s\n' 'Missing value for --rules.' >&2
                exit 2
            fi
            rules_file="$2"
            shift 2
            ;;
        -h|--help)
            sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            printf 'Unknown argument: %s\n' "$1" >&2
            exit 2
            ;;
    esac
done

no_decision() {
    printf '%s\n' '{}'
    exit 0
}

mode="${AZURE_SKILL_GATE:-strict}"
case "$mode" in
    strict|once) ;;
    *) no_decision ;;
esac

raw=$(cat)
[ -n "$raw" ] || no_decision

json_string_field() {
    printf '%s' "$raw" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" | head -n 1
}

tool=$(json_string_field toolName)
[ -n "$tool" ] || tool=$(json_string_field tool_name)
session=$(json_string_field sessionId)
[ -n "$session" ] || session=$(json_string_field session_id)
session=$(printf '%s' "$session" | tr -cd 'A-Za-z0-9._-')
[ -n "$tool" ] && [ -n "$session" ] || no_decision

state_dir="${AZURE_SKILL_GATE_STATE_DIR:-${TMPDIR:-/tmp}/azure-skill-gate}"
state_file="$state_dir/$session.txt"

record() {
    mkdir -p "$state_dir" 2>/dev/null && printf '%s\n' "$1" >> "$state_file" 2>/dev/null
}

state_has() {
    [ -f "$state_file" ] && grep -Fqx -- "$1" "$state_file" 2>/dev/null
}

# 1. Record skill loads.
case "$tool" in
    skill|Skill)
        # Matches both an object ("skill":"x") and a JSON-encoded string (\"skill\":\"x\").
        name=$(printf '%s' "$raw" | sed -n 's/.*"skill\\*"[[:space:]]*:[[:space:]]*\\*"\([^"\\]*\)\\*".*/\1/p' | head -n 1)
        name=${name##*:}  # Claude Code prefixes plugin skills, e.g. azure:azure-prepare
        [ -n "$name" ] && record "skill:$name"
        no_decision
        ;;
    view|Read|read_file)
        name=$(printf '%s' "$raw" | sed -n 's|.*/skills/\([A-Za-z0-9_-]*\)/SKILL\.md.*|\1|p' | head -n 1)
        [ -n "$name" ] && record "skill:$name"
        no_decision
        ;;
esac

# 2. Resolve the Azure MCP namespace.
namespace=""
case "$tool" in
    mcp__plugin_azure_azure__*) rest=${tool#mcp__plugin_azure_azure__}; namespace=${rest%%_*} ;;
    mcp_azure_mcp_*)            rest=${tool#mcp_azure_mcp_};            namespace=${rest%%_*} ;;
    azure-*)                    rest=${tool#azure-};                    namespace=${rest%%_*} ;;
    *_*)                        namespace=${tool%%_*} ;;
esac
[ -n "$namespace" ] || no_decision

# 3. Look up the rule.
[ -f "$rules_file" ] || no_decision
skills=""
while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
        ''|'#'*) continue ;;
    esac
    rule_ns=${line%%[[:space:]]*}
    rule_skills=${line#"$rule_ns"}
    rule_skills=$(printf '%s' "$rule_skills" | tr -d '[:space:]')
    if [ "$rule_ns" = "$namespace" ]; then
        case "$rule_skills" in
            ''|*[!a-z0-9_,-]*) ;;
            *) skills="$rule_skills" ;;
        esac
        break
    fi
done < "$rules_file"
[ -n "$skills" ] || no_decision

# 4. Allow when any mapped skill is loaded.
old_ifs=$IFS
IFS=','
for s in $skills; do
    if state_has "skill:$s"; then
        IFS=$old_ifs
        no_decision
    fi
done
IFS=$old_ifs

if [ "$mode" = "once" ] && state_has "denied:$namespace"; then
    no_decision
fi
record "denied:$namespace"

# 5. Deny with instructions. Rule tokens are validated above, so they are JSON-safe.
list=$(printf '%s' "$skills" | sed 's/,/, /g')
reason="Azure skill gate: Azure MCP \\\"$namespace\\\" tools overlap Azure skills. Load one of these skills with the skill tool first, then retry this call: $list."
printf '{"permissionDecision":"deny","permissionDecisionReason":"%s","hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$reason" "$reason"
exit 0
