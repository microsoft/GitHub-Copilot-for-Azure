# Azure skill gate: PreToolUse hook for Azure Copilot Skills (PowerShell twin of skill-gate.sh).
#
# Denies an Azure MCP tool call when its namespace overlaps an Azure skill (see
# skill-gate-rules.txt) and none of the mapped skills has been loaded in the
# current session. The denial reason tells the agent which skill to load, so it
# loads the skill and retries. Skill loads are recorded from this same hook:
# "skill"/"Skill" tool calls and reads of skills/<name>/SKILL.md.
#
# Usage: skill-gate.ps1 [-Rules <file>]
#   Reads the hook payload (JSON) from stdin and writes a decision to stdout:
#     {}                      no decision; the call proceeds normally
#     {"permissionDecision":"deny",...}  the call is blocked
#   It never emits "allow", so it can't bypass the client's own permission checks.
#
# Environment:
#   AZURE_SKILL_GATE            strict (default) | once | off (see skill-gate.sh)
#   AZURE_SKILL_GATE_STATE_DIR  where per-session state is kept
#                               (default: <temp>/azure-skill-gate)
#
# Exit codes: 0 = decision written (including fail-open on unreadable input);
#             2 = usage/argument error
#
# Compatible with Windows PowerShell 5.1 and PowerShell 7.

param(
    [string]$Rules = ""
)

function Write-NoDecision {
    Write-Output '{}'
    exit 0
}

if ([string]::IsNullOrWhiteSpace($Rules)) {
    $Rules = Join-Path $PSScriptRoot 'skill-gate-rules.txt'
}

$mode = $env:AZURE_SKILL_GATE
if ([string]::IsNullOrWhiteSpace($mode)) { $mode = 'strict' }
if ($mode -ne 'strict' -and $mode -ne 'once') { Write-NoDecision }

$raw = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($raw)) { Write-NoDecision }

try {
    $payload = $raw | ConvertFrom-Json -ErrorAction Stop
} catch {
    Write-NoDecision
}

function Get-Field([object]$obj, [string[]]$names) {
    foreach ($n in $names) {
        $p = $obj.PSObject.Properties[$n]
        if ($null -ne $p -and $null -ne $p.Value -and "$($p.Value)" -ne '') { return $p.Value }
    }
    return $null
}

$tool = [string](Get-Field $payload @('toolName', 'tool_name'))
$session = [string](Get-Field $payload @('sessionId', 'session_id'))
$session = $session -replace '[^A-Za-z0-9._-]', ''
if ($tool -eq '' -or $session -eq '') { Write-NoDecision }

$toolArgs = Get-Field $payload @('toolArgs', 'tool_input')
if ($toolArgs -is [string]) {
    try { $toolArgs = $toolArgs | ConvertFrom-Json -ErrorAction Stop } catch { $toolArgs = $null }
}

$stateDir = $env:AZURE_SKILL_GATE_STATE_DIR
if ([string]::IsNullOrWhiteSpace($stateDir)) {
    $stateDir = Join-Path ([System.IO.Path]::GetTempPath()) 'azure-skill-gate'
}
$stateFile = Join-Path $stateDir "$session.txt"

function Add-State([string]$entry) {
    try {
        if (-not (Test-Path -LiteralPath $stateDir)) {
            New-Item -ItemType Directory -Path $stateDir -Force -ErrorAction Stop | Out-Null
        }
        Add-Content -LiteralPath $stateFile -Value $entry -ErrorAction Stop
    } catch { }
}

function Test-State([string]$entry) {
    if (-not (Test-Path -LiteralPath $stateFile)) { return $false }
    $lines = Get-Content -LiteralPath $stateFile -ErrorAction SilentlyContinue
    return @($lines) -contains $entry
}

# 1. Record skill loads.
if ($tool -ceq 'skill' -or $tool -ceq 'Skill') {
    $name = $null
    if ($null -ne $toolArgs) { $name = [string](Get-Field $toolArgs @('skill')) }
    if ($name) {
        $name = $name.Substring($name.LastIndexOf(':') + 1)
        Add-State "skill:$name"
    }
    Write-NoDecision
}
if ($tool -ceq 'view' -or $tool -ceq 'Read' -or $tool -ceq 'read_file') {
    $m = [regex]::Match($raw, '[/\\]skills[/\\]+([A-Za-z0-9_-]+)[/\\]+SKILL\.md')
    if ($m.Success) { Add-State "skill:$($m.Groups[1].Value)" }
    Write-NoDecision
}

# 2. Resolve the Azure MCP namespace.
$namespace = ''
foreach ($prefix in @('mcp__plugin_azure_azure__', 'mcp_azure_mcp_', 'azure-')) {
    if ($tool.StartsWith($prefix, [System.StringComparison]::Ordinal)) {
        $namespace = ($tool.Substring($prefix.Length) -split '_', 2)[0]
        break
    }
}
if ($namespace -eq '' -and $tool.Contains('_')) {
    $namespace = ($tool -split '_', 2)[0]
}
if ($namespace -eq '') { Write-NoDecision }

# 3. Look up the rule.
if (-not (Test-Path -LiteralPath $Rules)) { Write-NoDecision }
$skills = ''
foreach ($line in (Get-Content -LiteralPath $Rules -ErrorAction SilentlyContinue)) {
    $trimmed = $line.Trim()
    if ($trimmed -eq '' -or $trimmed.StartsWith('#')) { continue }
    $parts = $trimmed -split '\s+', 2
    if ($parts[0] -ceq $namespace) {
        if ($parts.Count -eq 2) {
            $candidate = $parts[1] -replace '\s', ''
            if ($candidate -cmatch '^[a-z0-9_,-]+$') { $skills = $candidate }
        }
        break
    }
}
if ($skills -eq '') { Write-NoDecision }

# 4. Allow when any mapped skill is loaded.
$skillList = @($skills -split ',' | Where-Object { $_ -ne '' })
foreach ($s in $skillList) {
    if (Test-State "skill:$s") { Write-NoDecision }
}
if ($mode -eq 'once' -and (Test-State "denied:$namespace")) { Write-NoDecision }
Add-State "denied:$namespace"

# 5. Deny with instructions. Rule tokens are validated above, so they are JSON-safe.
$list = $skillList -join ', '
$reason = "Azure skill gate: Azure MCP `"$namespace`" tools overlap Azure skills. Load one of these skills with the skill tool first, then retry this call: $list."
$reasonJson = $reason.Replace('"', '\"')
Write-Output ('{"permissionDecision":"deny","permissionDecisionReason":"' + $reasonJson + '","hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"' + $reasonJson + '"}}')
exit 0
