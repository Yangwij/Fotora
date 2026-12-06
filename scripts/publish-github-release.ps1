[CmdletBinding()]
param(
  [string]$Version = "",
  [string]$NotesPath = "",
  [string]$InstallerPath = "release\Fotora.exe",
  [string]$Repository = "Yangwij/Fotora",
  [switch]$Publish
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot

function Resolve-ProjectPath {
  param([string]$Path)
  if ([System.IO.Path]::IsPathRooted($Path)) {
    return $Path
  }
  return Join-Path $projectRoot $Path
}

function Invoke-GitText {
  param([string[]]$Arguments)
  $output = & git @Arguments 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "git $($Arguments -join ' ') failed: $($output -join [Environment]::NewLine)"
  }
  return (($output | ForEach-Object { $_.ToString() }) -join "`n").Trim()
}

function Get-GitHubToken {
  $credentialText = "protocol=https`nhost=github.com`n`n" | & git credential fill 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "Unable to read GitHub credentials from git credential helper."
  }
  $tokenLine = $credentialText |
    Where-Object { $_.ToString() -like "password=*" } |
    Select-Object -First 1
  if (-not $tokenLine) {
    throw "GitHub credential helper did not return a password."
  }
  return $tokenLine.ToString().Substring("password=".Length)
}

function Get-ResponseStatusCode {
  param($ErrorRecord)
  try {
    return [int]$ErrorRecord.Exception.Response.StatusCode
  } catch {
    return 0
  }
}

$package = Get-Content -LiteralPath (Join-Path $projectRoot "package.json") -Raw |
  ConvertFrom-Json
if (-not $Version) {
  $Version = [string]$package.version
}
if ($Version -notmatch "^\d+\.\d+\.\d+$") {
  throw "Version must use X.Y.Z format. Received: $Version"
}
if ([string]$package.version -ne $Version) {
  throw "package.json version is $($package.version), not $Version."
}

if (-not $NotesPath) {
  $NotesPath = "docs\releases\$Version.md"
}
$notesFile = Resolve-ProjectPath $NotesPath
$installer = Resolve-ProjectPath $InstallerPath
if (-not (Test-Path -LiteralPath $notesFile -PathType Leaf)) {
  throw "Release notes not found: $notesFile"
}
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
  throw "Installer not found: $installer"
}

$body = (Get-Content -LiteralPath $notesFile -Raw -Encoding UTF8).Trim()
$summary = "<summary><strong>$Version</strong></summary>"
if ($body -notmatch "<details open>") {
  throw "Release notes must contain one expanded <details open> block."
}
if (-not $body.Contains($summary)) {
  throw "Release notes summary must contain only the version: $summary"
}
$summaryLines = $body -split "\r?\n" |
  Where-Object { $_.Trim().StartsWith("<summary>") }
if ($summaryLines.Count -ne 1 -or $summaryLines[0].Trim() -ne $summary) {
  throw "Release notes must contain exactly one summary: $summary"
}
if (([regex]::Matches($body, "<details(?:\s|>)")).Count -ne 1) {
  throw "Release notes must contain exactly one version block."
}
if ($body -match "上一个版本|安装包已更新") {
  throw "Remove redundant previous-version and installation text from release notes."
}
if ($body -notmatch "(?m)^### (新增|优化|修复)\s*$") {
  throw "Release notes need at least one of the 新增/优化/修复 sections."
}

$installerVersion = (Get-Item -LiteralPath $installer).VersionInfo.ProductVersion
if ([string]$installerVersion -ne $Version) {
  throw "Installer ProductVersion is $installerVersion, not $Version. Rebuild it."
}
$installerSize = (Get-Item -LiteralPath $installer).Length

$head = Invoke-GitText @("rev-parse", "HEAD")
$remoteMainLine = Invoke-GitText @("ls-remote", "origin", "refs/heads/main")
$remoteMain = ($remoteMainLine -split "\s+")[0]
if ($remoteMain -ne $head) {
  throw "origin/main is $remoteMain but HEAD is $head. Push main before publishing."
}

$tagName = "v$Version"
$localTag = Invoke-GitText @("rev-parse", "refs/tags/$tagName")
if ($localTag -ne $head) {
  throw "Local tag $tagName must point to HEAD ($head)."
}
$remoteTagLine = Invoke-GitText @("ls-remote", "origin", "refs/tags/$tagName")
$remoteTag = ($remoteTagLine -split "\s+")[0]
if ($remoteTag -ne $localTag) {
  throw "Remote tag $tagName does not match the local tag. Push it before publishing."
}

$token = Get-GitHubToken
$headers = @{
  Authorization = "Bearer $token"
  "User-Agent" = "Fotora-Release"
  Accept = "application/vnd.github+json"
  "X-GitHub-Api-Version" = "2022-11-28"
}

$releaseExists = $false
try {
  $null = Invoke-RestMethod -Method Get -Headers $headers `
    -Uri "https://api.github.com/repos/$Repository/releases/tags/$tagName"
  $releaseExists = $true
} catch {
  if ((Get-ResponseStatusCode $_) -ne 404) {
    throw
  }
}
if ($releaseExists) {
  throw "Release $tagName already exists. Old releases are immutable."
}

$title = "Fotora $Version"
$label = "Fotora v$Version.exe"
Write-Host "Release plan"
Write-Host "  tag:       $tagName"
Write-Host "  title:     $title"
Write-Host "  asset:     Fotora.exe"
Write-Host "  label:     $label"
Write-Host "  installer: $installer ($installerSize bytes)"
Write-Host "  notes:     $notesFile"

if (-not $Publish) {
  Write-Host "Preflight passed. Re-run with -Publish to create a new Release."
  exit 0
}

# Create a draft first so the latest public Release stays intact until the asset
# has uploaded successfully. This script never edits an existing Release.
$createPayload = @{
  tag_name = $tagName
  target_commitish = $head
  name = $title
  body = $body
  draft = $true
  prerelease = $false
  make_latest = "false"
} | ConvertTo-Json -Depth 6

$draft = Invoke-RestMethod -Method Post -Headers $headers `
  -ContentType "application/json; charset=utf-8" -Body $createPayload `
  -Uri "https://api.github.com/repos/$Repository/releases"

try {
  $encodedLabel = [System.Uri]::EscapeDataString($label)
  $uploadUri = "https://uploads.github.com/repos/$Repository/releases/$($draft.id)/assets?name=Fotora.exe&label=$encodedLabel"
  $asset = Invoke-RestMethod -Method Post -Headers $headers `
    -ContentType "application/octet-stream" -InFile $installer `
    -Uri $uploadUri -TimeoutSec 600

  if ($asset.name -ne "Fotora.exe" -or $asset.label -ne $label) {
    throw "Uploaded asset identity mismatch. Draft Release ID: $($draft.id)"
  }
  if ([int64]$asset.size -ne [int64]$installerSize) {
    throw "Uploaded asset size mismatch. Draft Release ID: $($draft.id)"
  }

  $publishPayload = @{
    draft = $false
    make_latest = "true"
  } | ConvertTo-Json
  $release = Invoke-RestMethod -Method Patch -Headers $headers `
    -ContentType "application/json; charset=utf-8" -Body $publishPayload `
    -Uri "https://api.github.com/repos/$Repository/releases/$($draft.id)"
} catch {
  Write-Error "Publishing stopped before the draft became public. Draft Release ID: $($draft.id). $($_.Exception.Message)"
  throw
}

$latest = $null
for ($attempt = 0; $attempt -lt 6; $attempt += 1) {
  $latest = Invoke-RestMethod -Method Get -Headers $headers `
    -Uri "https://api.github.com/repos/$Repository/releases/latest"
  if ($latest.tag_name -eq $tagName) {
    break
  }
  if ($attempt -lt 5) {
    Start-Sleep -Seconds 2
  }
}
if ($latest.tag_name -ne $tagName) {
  throw "GitHub latest Release is $($latest.tag_name), not $tagName."
}
$latestAsset = $latest.assets |
  Where-Object { $_.name -eq "Fotora.exe" } |
  Select-Object -First 1
if (-not $latestAsset) {
  throw "Latest Release does not expose Fotora.exe."
}
if ($latestAsset.label -ne $label) {
  throw "Latest asset label is $($latestAsset.label), not $label."
}
if ([int64]$latestAsset.size -ne [int64]$installerSize) {
  throw "Latest Release asset size does not match the local installer."
}

$downloadUrl = "https://github.com/$Repository/releases/latest/download/Fotora.exe"
$downloadHead = Invoke-WebRequest -UseBasicParsing -Method Head `
  -MaximumRedirection 10 -Uri $downloadUrl
$downloadLength = [string](
  $downloadHead.Headers."Content-Length" |
    Select-Object -First 1
)
if ([int64]$downloadLength -ne [int64]$installerSize) {
  throw "Latest download size is $downloadLength, not $installerSize."
}

Write-Host "Published $title"
Write-Host "  release: $($release.html_url)"
Write-Host "  asset:   $($asset.browser_download_url)"
Write-Host "  size:    $($asset.size) bytes"
Write-Host "  latest:  $downloadUrl"
