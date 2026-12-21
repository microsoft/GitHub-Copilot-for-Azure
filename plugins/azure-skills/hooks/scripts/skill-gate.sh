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
#   AZURE_SKILL_GATE            on (default): deny until a mapped skill loads, at
#                                 most AZURE_SKILL_GATE_MAX_DENIES times per
#                                 namespace per session, then allow
#                               strict: deny until a mapped skill loads, without
#                                 a limit (for testing)
#                               once: same as on with a limit of 1
#                               off: never deny
#   AZURE_SKILL_GATE_MAX_DENIES deny limit per namespace per session in "on"
#                               mode (positive integer, default 1)
#   AZURE_SKILL_GATE_STATE_DIR  where per-session state is kept
#                               (default: ${TMPDIR:-/tmp}/azure-skill-gate)
#
# The gate fails open: a missing session id, unreadable input, a missing rules
# file, or state that can't be read or written never blocks a call. The deny
# limit keeps a missed skill load from blocking a namespace for the session.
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
            sed -n '2,42p' "$0" | sed 's/^# \{0,1\}//'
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

mode="${AZURE_SKILL_GATE:-on}"
max_denies="${AZURE_SKILL_GATE_MAX_DENIES:-1}"
case "$max_denies" in
    ''|*[!0-9]*|0*) max_denies=1 ;;
esac
case "$mode" in
    on) ;;
    once) mode=on; max_denies=1 ;;
    strict) max_denies=0 ;;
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

state_count() {
    if [ -f "$state_file" ]; then
        grep -Fcx -- "$1" "$state_file" 2>/dev/null
    else
        echo 0
    fi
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

# 4. Allow when any mapped skill is loaded. State that exists but can't be read
#    may hide a loaded skill, so fail open.
if [ -e "$state_file" ] && [ ! -r "$state_file" ]; then
    no_decision
fi
old_ifs=$IFS
IFS=','
for s in $skills; do
    if state_has "skill:$s"; then
        IFS=$old_ifs
        no_decision
    fi
done
IFS=$old_ifs

# 5. Allow once the deny limit is used up, so a missed skill load can't block
#    the namespace for the rest of the session.
if [ "$max_denies" -gt 0 ]; then
    denies=$(state_count "denied:$namespace")
    case "$denies" in
        ''|*[!0-9]*) no_decision ;;
    esac
    [ "$denies" -lt "$max_denies" ] || no_decision
fi

# Deny only when the denial is recorded; otherwise the limit can't be enforced.
record "denied:$namespace" || no_decision

# 6. Deny with instructions. Rule tokens are validated above, so they are JSON-safe.
list=$(printf '%s' "$skills" | sed 's/,/, /g')
reason="Azure skill gate: Azure MCP \\\"$namespace\\\" tools overlap Azure skills. Load one of these skills with the skill tool first, then retry this call: $list. If one of them is already loaded, retry the call."
printf '{"permissionDecision":"deny","permissionDecisionReason":"%s","hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$reason" "$reason"
exit 0
