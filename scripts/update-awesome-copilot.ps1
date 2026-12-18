<#
.SYNOPSIS
Updates the awesome-copilot marketplace entries sourced from microsoft/azure-skills.
.DESCRIPTION
Reads Azure plugin manifests from microsoft/azure-skills main through the
GitHub API and compares their versions and pinned commits with awesome-copilot's
upstream/main. For each changed listing, it validates the update, pushes a
branch to the origin fork, and opens a PR against github/awesome-copilot:main.
Unlisted plugins are reported, not added. The awesome-copilot checkout is not
switched or reset. No local azure-skills checkout is needed.

.PARAMETER AwesomeCopilotPath
Required path to the awesome-copilot checkout root. Its upstream remote must
point to github/awesome-copilot and origin must point to a fork of that repo.

.PARAMETER WhatIf
Preview the proposed updates. This still fetches awesome-copilot and reads
GitHub, but does not create branches or commits, push changes, or open PRs.

.EXAMPLE
pwsh -File .\scripts\update-awesome-copilot.ps1 -AwesomeCopilotPath 'D:\repos\awesome-copilot' -WhatIf

From this repository's root, preview the proposed updates.

.EXAMPLE
pwsh -File .\scripts\update-awesome-copilot.ps1 -AwesomeCopilotPath 'D:\repos\awesome-copilot'

From this repository's root, validate, push, and open PRs for the proposed updates.

.NOTES
Use PowerShell 7 with Git, GitHub CLI (gh), Node.js, and npm on PATH.
For a live run, install dependencies in the awesome-copilot checkout with
npm ci using package files that match upstream/main. The active gh credentials
must be authorized to open upstream PRs. If PR creation fails with a SAML SSO
authorization error, GH_TOKEN may be overriding the saved gh login. If the
saved gh account is authorized for the upstream organization, remove the
override from the current PowerShell process and verify the selected login:

    Remove-Item Env:\GH_TOKEN -ErrorAction SilentlyContinue
    gh auth status --hostname github.com

Then rerun the script. Removing this process-level variable does not change
saved credentials. Do not print or share the token value.

The script reuses matching pushed branches and open PRs. If a failure leaves
a temporary worktree, the script prints its path. Inspect it, then use
git worktree remove <path> once it is clean. Before retrying, inspect any
remaining unpushed update branch and remove it only if it is safe to discard.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$AwesomeCopilotPath,

    [switch]$WhatIf
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$script:SourceRepository = 'microsoft/azure-skills'
$script:UpstreamRepository = 'github/awesome-copilot'
$script:SourceDirectory = '.github/plugins'

function Invoke-Checked {
    param([string]$Command, [string[]]$Arguments)

    $output = @(& $Command @Arguments)
    if ($LASTEXITCODE -ne 0) {
        throw "$Command failed with exit code ${LASTEXITCODE}: $($Arguments -join ' ')`n$($output -join "`n")"
    }
    return ($output -join "`n")
}

function Invoke-Git {
    param([string[]]$Arguments)
    Invoke-Checked 'git' (@('-C', $script:RepositoryRoot) + $Arguments)
}

function Resolve-CheckoutPath {
    param([string]$Path)
    $resolved = (Resolve-Path -LiteralPath $Path).ProviderPath
    $root = Invoke-Checked 'git' @('-C', $resolved, 'rev-parse', '--show-toplevel')
    if ((Resolve-Path -LiteralPath $root).ProviderPath.TrimEnd('\', '/') -ne $resolved.TrimEnd('\', '/')) {
        throw "Expected a repository root, not a subdirectory: $Path"
    }
    return $resolved
}

function Get-RepositoryName {
    param([string]$Url)
    if ($Url -notmatch '^(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)([^/]+)/([^/]+?)(?:\.git)?/?$') {
        throw "Expected a github.com remote URL, got: $Url"
    }
    return "$($Matches[1])/$($Matches[2])"
}

function Get-JsonFromGit {
    param([string]$Revision, [string]$Path)
    $text = Invoke-Git @('show', "${Revision}:${Path}")
    return ,(ConvertFrom-Json -InputObject $text -AsHashtable -NoEnumerate)
}

function Get-JsonFromGh {
    param([string]$Endpoint)
    $text = Invoke-Checked 'gh' @('api', $Endpoint)
    return (ConvertFrom-Json -InputObject $text -AsHashtable -NoEnumerate)
}

function Invoke-SourceApi {
    param([string]$Endpoint, [string[]]$Arguments = @())
    Invoke-Checked 'gh' (@('api', "repos/$script:SourceRepository/$Endpoint") + $Arguments)
}

function Get-PluginEntry {
    param($Document, [string]$Name)
    $entries = if ($Document -is [array]) { $Document } else { $Document.plugins }
    $matches = @($entries | Where-Object { $_.name -eq $Name -and $_.source.repo -eq $script:SourceRepository })
    if ($matches.Count -ne 1) {
        throw "Expected exactly one $Name entry from $script:SourceRepository; found $($matches.Count)."
    }
    return $matches[0]
}

function Test-ExpectedChange {
    param([string]$Before, [string]$After, [string]$Name, [string]$Version, [string]$Sha)
    foreach ($path in @('plugins/external.json', '.github/plugin/marketplace.json')) {
        $original = Get-JsonFromGit $Before $path
        $updated = Get-JsonFromGit $After $path
        $entry = Get-PluginEntry $original $Name
        $entry.version = $Version
        $entry.source.sha = $Sha
        if ((ConvertTo-Json -InputObject $original -Depth 100 -Compress) -cne
            (ConvertTo-Json -InputObject $updated -Depth 100 -Compress)) {
            return $false
        }
    }
    $paths = @((Invoke-Git @('diff', '--name-only', $Before, $After)) -split "`n" | Where-Object { $_ })
    return (($paths | Sort-Object) -join "`n") -ceq ".github/plugin/marketplace.json`nplugins/external.json"
}

function Get-OpenPullRequest {
    param([string]$ForkOwner, [string]$Branch)
    $head = [Uri]::EscapeDataString("${ForkOwner}:${Branch}")
    $pulls = @(Get-JsonFromGh "repos/$script:UpstreamRepository/pulls?state=open&base=main&head=$head&per_page=100")
    if ($pulls.Count -gt 1) {
        throw "Multiple open pull requests found for $ForkOwner`:$Branch."
    }
    if ($pulls.Count -eq 1) { return $pulls[0] }
}

function New-PullRequestBody {
    param([string]$Template, [string]$Name, [string]$OldVersion, [string]$Version, [string]$Sha)
    $descriptionMarker = '<!-- Briefly describe your contribution and its purpose. Include any relevant context or usage notes. -->'
    $notesMarker = '<!-- Add any additional information or context for reviewers here. -->'
    if (-not $Template.Contains($descriptionMarker) -or -not $Template.Contains($notesMarker)) {
        throw 'The upstream pull request template has changed; update this script before creating a PR.'
    }
    $description = "The $Name plugin listing is outdated. Update it from $OldVersion to $Version, pin source commit ``$Sha``, and regenerate the marketplace."
    $notes = "- ``npm run build`` - passed.`n- ``npm run plugin:validate`` - passed.`n- Plugin installation testing with GitHub Copilot was not run."
    $body = $Template.Replace($descriptionMarker, "$descriptionMarker`n`n$description")
    $body = $body.Replace($notesMarker, "$notesMarker`n`n$notes")
    $body = $body.Replace('- [ ] I am targeting the `main` branch for this pull request.', '- [x] I am targeting the `main` branch for this pull request.')
    $body = $body.Replace('- [ ] Update to existing instruction, prompt, agent, plugin, skill, workflow, or canvas extension.', '- [x] Update to existing instruction, prompt, agent, plugin, skill, workflow, or canvas extension.')
    return $body
}

function Update-ExternalEntry {
    param([string]$Worktree, [string]$Name, [string]$Version, [string]$Sha)
    # Keep the repository's JSON formatting and UTF-8 encoding.
    $code = @'
const fs = require('node:fs');
const [file, name, version, sha] = process.argv.slice(1);
const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
const matches = entries.filter(p => p.name === name && p.source?.repo === 'microsoft/azure-skills');
if (matches.length !== 1) throw new Error(`Expected exactly one entry for ${name}`);
matches[0].version = version;
matches[0].source.sha = sha;
fs.writeFileSync(file, JSON.stringify(entries, null, 2) + '\n');
'@
    $file = Join-Path $Worktree 'plugins/external.json'
    $null = Invoke-Checked 'node' @('-e', $code, $file, $Name, $Version, $Sha)
}

function Invoke-AzureSkillsUpdate {
    $script:RepositoryRoot = Resolve-CheckoutPath $AwesomeCopilotPath
    $upstream = Get-RepositoryName (Invoke-Git @('remote', 'get-url', 'upstream'))
    $fork = Get-RepositoryName (Invoke-Git @('remote', 'get-url', 'origin'))
    if ($upstream -ne $script:UpstreamRepository) {
        throw "The upstream remote must point to $script:UpstreamRepository, not $upstream."
    }
    $forkInfo = Get-JsonFromGh "repos/$fork"
    if (-not $forkInfo.fork -or $forkInfo.parent.full_name -ne $script:UpstreamRepository) {
        throw "The origin remote must be a fork of $script:UpstreamRepository."
    }
    $forkOwner = $forkInfo.owner.login
    $null = Invoke-Git @('fetch', '--no-tags', 'upstream', 'main')
    $base = Invoke-Git @('rev-parse', 'upstream/main')
    $sourceHead = Invoke-SourceApi 'commits/main' @('--jq', '.sha')
    if ($sourceHead -notmatch '^[a-f0-9]{40}$') { throw 'Invalid source commit SHA.' }
    $catalog = Get-JsonFromGit $base 'plugins/external.json'
    $marketplace = Get-JsonFromGit $base '.github/plugin/marketplace.json'
    $template = Invoke-Git @('show', "${base}:.github/pull_request_template.md")
    $directories = @((Invoke-SourceApi "contents/${script:SourceDirectory}?ref=$sourceHead" @('--jq', '.[] | select(.type == "dir") | .name')) -split "`n" | Where-Object { $_ })
    $updates = [System.Collections.Generic.List[object]]::new()
    $seenPaths = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)

    foreach ($directory in $directories) {
        if ($directory -notmatch '^[a-z0-9]+(?:-[a-z0-9]+)*$') {
            throw "Invalid source plugin directory: $directory"
        }
        $path = "$script:SourceDirectory/$directory"
        $null = $seenPaths.Add($path)
        $manifestText = Invoke-SourceApi "contents/$path/plugin.json?ref=$sourceHead" @('-H', 'Accept: application/vnd.github.raw')
        $plugin = ConvertFrom-Json -InputObject $manifestText -AsHashtable
        if ($plugin.name -notmatch '^[a-z0-9]+(?:-[a-z0-9]+)*$' -or
            $plugin.version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$') {
            throw "Invalid plugin name or version in $path/plugin.json."
        }
        $matches = @($catalog | Where-Object { $_.source.repo -eq $script:SourceRepository -and $_.source.path -eq $path })
        if ($matches.Count -eq 0) {
            Write-Host "$($plugin.name): not listed in awesome-copilot."
            continue
        }
        if ($matches.Count -ne 1 -or $matches[0].name -ne $plugin.name) {
            throw "Catalog entries for $path are ambiguous or do not match the source manifest."
        }
        $entry = $matches[0]
        $marketEntry = Get-PluginEntry $marketplace $plugin.name
        if ((ConvertTo-Json -InputObject $entry -Depth 100 -Compress) -cne
            (ConvertTo-Json -InputObject $marketEntry -Depth 100 -Compress)) {
            throw "Marketplace entry for $($plugin.name) differs from external.json."
        }
        if ($entry.source.Contains('ref')) {
            throw "$($plugin.name) has a source ref as well as a SHA; resolve ref consistency manually."
        }
        $sha = Invoke-SourceApi "commits?sha=$sourceHead&path=$path&per_page=1" @('--jq', '.[0].sha')
        if ($sha -notmatch '^[a-f0-9]{40}$') {
            throw "Could not determine the latest path commit for $path."
        }
        if ($entry.version -eq $plugin.version -and $entry.source['sha'] -eq $sha) {
            Write-Host "$($plugin.name): current ($($plugin.version))."
            continue
        }
        $updates.Add([pscustomobject]@{
            Name = $plugin.name; OldVersion = $entry.version; Version = $plugin.version; Sha = $sha
        })
    }
    foreach ($entry in $catalog) {
        if ($entry.source.repo -eq $script:SourceRepository -and -not $seenPaths.Contains($entry.source.path)) {
            Write-Warning "$($entry.name): listed source path $($entry.source.path) is missing from $script:SourceRepository."
        }
    }

    if ($updates.Count -eq 0) {
        Write-Host 'All listed Azure plugins are current.'
        return
    }
    foreach ($update in $updates) {
        Write-Host "$($update.Name): $($update.OldVersion) -> $($update.Version) ($($update.Sha))"
    }
    if ($WhatIf) { return }

    foreach ($update in $updates) {
        $name = $update.Name
        $version = $update.Version
        $sha = $update.Sha
        $descriptionMarker = '<!-- Briefly describe your contribution and its purpose. Include any relevant context or usage notes. -->'
        $notesMarker = '<!-- Add any additional information or context for reviewers here. -->'
        if (-not $template.Contains($descriptionMarker) -or -not $template.Contains($notesMarker)) {
            throw 'The upstream pull request template has changed; update this script before creating a PR.'
        }
        $versionSlug = $version.Replace('+', '-')
        $branch = "update/$name-$versionSlug"
        $remote = Invoke-Git @('ls-remote', '--heads', 'origin', "refs/heads/$branch")
        if ($remote) {
            $null = Invoke-Git @('fetch', '--no-tags', 'origin', "refs/heads/$branch")
            $remoteCommit = Invoke-Git @('rev-parse', 'FETCH_HEAD')
            $parent = Invoke-Git @('rev-parse', "${remoteCommit}^")
            if (-not (Test-ExpectedChange $parent $remoteCommit $name $version $sha)) {
                $existing = Get-OpenPullRequest $forkOwner $branch
                if ($existing) {
                    throw "An open PR for $name has different content ($($existing.html_url)); resolve it before creating another."
                }
                $branch = "update/$name-$versionSlug-$($sha.Substring(0, 8))"
                $remote = Invoke-Git @('ls-remote', '--heads', 'origin', "refs/heads/$branch")
                if ($remote) {
                    $null = Invoke-Git @('fetch', '--no-tags', 'origin', "refs/heads/$branch")
                    $remoteCommit = Invoke-Git @('rev-parse', 'FETCH_HEAD')
                    $parent = Invoke-Git @('rev-parse', "${remoteCommit}^")
                    if (-not (Test-ExpectedChange $parent $remoteCommit $name $version $sha)) {
                        throw "Existing origin branch $branch does not contain the expected update; refusing to overwrite it."
                    }
                }
            }
        }

        if ($remote) {
            # Accept only a single update commit on top of upstream history.
            $parent = Invoke-Git @('rev-parse', "${remoteCommit}^")
            $null = & git -C $script:RepositoryRoot merge-base --is-ancestor $parent $base
            if ($LASTEXITCODE -eq 1) {
                throw "Existing origin branch $branch contains commits that are not on upstream/main; resolve it before rerunning."
            } elseif ($LASTEXITCODE -ne 0) {
                throw "git merge-base failed with exit code $LASTEXITCODE for branch $branch."
            }
            $existing = Get-OpenPullRequest $forkOwner $branch
            if ($existing) {
                Write-Host "$name`: existing PR $($existing.html_url)"
                continue
            }
            Write-Host "$name`: resuming previously pushed branch $branch."
            $worktreeRevision = $remoteCommit
        } else {
            $local = Invoke-Git @('branch', '--list', $branch)
            if ($local) { throw "Local branch $branch already exists; refusing to overwrite it." }
            $worktreeRevision = $base
        }

        $worktree = Join-Path ([IO.Path]::GetTempPath()) "awesome-copilot-azure-$([guid]::NewGuid().ToString('N'))"
        $success = $false
        $dependencyLink = $null
        try {
            if ($remote) {
                $null = Invoke-Git @('worktree', 'add', '--detach', $worktree, $worktreeRevision)
            } else {
                $null = Invoke-Git @('worktree', 'add', '--no-track', '-b', $branch, $worktree, $base)
            }
            $dependencies = Join-Path $script:RepositoryRoot 'node_modules'
            if (-not (Test-Path -LiteralPath $dependencies)) {
                throw 'Missing node_modules in the source checkout. Run npm ci there first.'
            }
            foreach ($file in @('package.json', 'package-lock.json')) {
                if ((Get-FileHash -LiteralPath (Join-Path $script:RepositoryRoot $file)).Hash -ne
                    (Get-FileHash -LiteralPath (Join-Path $worktree $file)).Hash) {
                    throw "$file differs from the update branch. Install matching dependencies before running this script."
                }
            }
            $dependencyLink = Join-Path $worktree 'node_modules'
            $linkType = if ($IsWindows) { 'Junction' } else { 'SymbolicLink' }
            $null = New-Item -ItemType $linkType -Path $dependencyLink -Target $dependencies
            if (-not $remote) { Update-ExternalEntry $worktree $name $version $sha }
            Push-Location $worktree
            try {
                $null = Invoke-Checked 'npm' @('run', 'build')
                $null = Invoke-Checked 'npm' @('run', 'plugin:validate')
            } finally { Pop-Location }
            if ($remote) {
                $status = Invoke-Checked 'git' @('-C', $worktree, 'status', '--porcelain', '--untracked-files=normal')
                if ($status) {
                    throw "Build changed the existing branch ${branch}:`n$status"
                }
            } else {
                $null = Invoke-Checked 'git' @('-C', $worktree, 'add', '--', 'plugins/external.json', '.github/plugin/marketplace.json')
                $tree = Invoke-Checked 'git' @('-C', $worktree, 'write-tree')
                if (-not (Test-ExpectedChange $base $tree $name $version $sha)) {
                    throw "The staged update for $name contains unexpected changes."
                }
                $status = @((Invoke-Checked 'git' @('-C', $worktree, 'status', '--porcelain', '--untracked-files=normal')) -split "`n")
                if (@($status | Where-Object { $_ -notmatch '^M  (plugins/external\.json|\.github/plugin/marketplace\.json)$' }).Count -ne 0) {
                    throw "The build produced unexpected changes for $name."
                }
                $null = Invoke-Checked 'git' @('-C', $worktree, 'diff', '--cached', '--check')
                $null = Invoke-Checked 'git' @('-C', $worktree, 'commit', '-m', "Update $name plugin to $version", '-m', 'Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>')
                $null = Invoke-Git @('push', "--force-with-lease=refs/heads/${branch}:", 'origin', "refs/heads/${branch}:refs/heads/${branch}")
            }

            $headSha = Invoke-Checked 'git' @('-C', $worktree, 'rev-parse', 'HEAD')
            $published = Invoke-Git @('ls-remote', '--heads', 'origin', "refs/heads/$branch")
            if (($published -split '\s+')[0] -ne $headSha) {
                throw "The published branch $branch does not match the verified commit."
            }
            $body = New-PullRequestBody $template $name $update.OldVersion $version $sha
            $bodyFile = Join-Path $worktree '.azure-update-pr-body.tmp'
            [IO.File]::WriteAllText($bodyFile, $body, [Text.UTF8Encoding]::new($false))
            try {
                $url = Invoke-Checked 'gh' @('pr', 'create', '--repo', $script:UpstreamRepository, '--base', 'main', '--head', "${forkOwner}:${branch}", '--title', "Update $name plugin to $version", '--body-file', $bodyFile)
            } finally {
                if (Test-Path -LiteralPath $bodyFile) { Remove-Item -LiteralPath $bodyFile }
            }
            Write-Host "$name`: $url"
            $success = $true
        } finally {
            if ($dependencyLink -and (Test-Path -LiteralPath $dependencyLink)) {
                Remove-Item -LiteralPath $dependencyLink
            }
            if ($success -and (Test-Path -LiteralPath $worktree)) {
                $null = Invoke-Git @('worktree', 'remove', $worktree)
            } elseif (Test-Path -LiteralPath $worktree) {
                Write-Warning "Update stopped; worktree retained for inspection: $worktree"
            }
        }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    Invoke-AzureSkillsUpdate
}
