<#
Board marks for the multi-AI progress board. server.mjs reads <stateDir>\tasks\ and lights each task.
(stateDir = BOARD_STATE_DIR, or "stateDir" in the config, default logs\board next to the config file)

  # Open a task — an agent turns green when its expected file appears
  Board-Mark.ps1 -Project my-app -Id T-12 -Open -Title 'Design review' `
                 -Expect 'Codex=docs\handoff\T-12-Codex.md','Gemini=docs\handoff\T-12-Gemini.md'
  # Progress marks (any worker) — "working" resets the stall clock
  Board-Mark.ps1 -Project my-app -Id T-12 -Agent Codex -State working -Note 'half done'
  Board-Mark.ps1 -Project my-app -Id T-12 -Agent Codex -State done      # done without a file
  Board-Mark.ps1 -Project my-app -Id T-12 -Agent Codex -State blocked -Note 'needs user decision'
  # Close (hide from the board)
  Board-Mark.ps1 -Project my-app -Id T-12 -Close
Projects with "autoScan" pick up <autoScan>\*.md directives automatically, so -Open is not needed there.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Project,
  [Parameter(Mandatory)][string]$Id,
  [switch]$Open, [string]$Title = '', [string]$Session = '', [string[]]$Expect = @(),
  [string]$Agent = '', [ValidateSet('working','done','blocked','reset')][string]$State = '', [string]$Note = '',
  [switch]$Close,
  # Board config (default: BOARD_CONFIG, else board.json next to this script)
  [string]$Config = $(if ($env:BOARD_CONFIG) { $env:BOARD_CONFIG } else { Join-Path $PSScriptRoot 'board.json' })
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Config)) { Write-Host "[거부] 설정 파일 없음: $Config (board.example.json 을 board.json 으로 복사)"; exit 2 }
$Config = (Resolve-Path -LiteralPath $Config).Path
$cfgDir = Split-Path $Config
$cfg = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json
$pj = $cfg.projects | Where-Object { $_.name -eq $Project }
function Stop-Mark([string]$m) { Write-Host "[거부] $m"; exit 2 }
if (-not $pj) { Stop-Mark "프로젝트 '$Project' 가 board.json 에 없음 (있는 것: $(($cfg.projects | ForEach-Object name) -join ', '))" }
if ($Id -notmatch '^[\w\-\.가-힣]{1,60}$') { Stop-Mark 'Id 는 글자·숫자·_·-·. 60자 이하' }
if (-not ($Open -or $Close -or $State)) { Stop-Mark '-Open / -State / -Close 중 하나가 필요' }
if ($State -and -not $Agent) { Stop-Mark '-State 에는 -Agent 가 필요' }
if ($Agent -and $Agent -notmatch '^[\w\-가-힣()]{1,30}$') { Stop-Mark 'Agent 이름 모양이 이상함' }
foreach ($s in @($Title, $Session, $Note)) {
  if ($s.Length -gt 200) { Stop-Mark '제목·세션·메모는 200자 이하' }
  if ($s -match 'sk-[A-Za-z0-9_\-]{20,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|discord(app)?\.com/api/webhooks|eyJ[\w-]{8,}\.[\w-]{8,}\.') { Stop-Mark '비밀값 모양이 들어 있음 — 값은 표시하지 않음' }
}

$stateDir = if ($env:BOARD_STATE_DIR) { $env:BOARD_STATE_DIR } elseif ($cfg.PSObject.Properties['stateDir'] -and $cfg.stateDir) { $cfg.stateDir } else { 'logs\board' }
if (-not [IO.Path]::IsPathRooted($stateDir)) { $stateDir = Join-Path $cfgDir $stateDir }
$dir = Join-Path $stateDir 'tasks'
New-Item -ItemType Directory -Force $dir | Out-Null
$file = Join-Path $dir ("{0}__{1}.json" -f $Project, $Id)
$t = if (Test-Path $file) { Get-Content $file -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
$now = (Get-Date).ToUniversalTime().ToString('o')

if (-not $t -or ($Open -and $t.closed)) {
  $t = [pscustomobject]@{ project = $Project; id = $Id; title = ''; session = ''; openedAt = $now; closed = $false; agents = [pscustomobject]@{} }
}
if ($Open) {
  if ($Title)   { $t.title = $Title }
  if ($Session) { $t.session = $Session }
  # powershell -File 로 부르면 목록이 한 문자열로 온다 → 쉼표·세미콜론으로 나눈다
  $Expect = @($Expect | ForEach-Object { $_ -split '[,;]' } | ForEach-Object { $_.Trim().Trim("'", '"') } | Where-Object { $_ })
  foreach ($e in $Expect) {
    if ($e -notmatch '^(?<a>[^=]+)=(?<p>.+)$') { Stop-Mark "-Expect 는 '담당=상대경로' 모양: $e" }
    $a = $Matches.a.Trim(); $p = $Matches.p.Trim()
    if ($a -notmatch '^[\w\-가-힣()]{1,30}$') { Stop-Mark "담당 이름 모양이 이상함: $a" }
    if ([IO.Path]::IsPathRooted($p) -or ($p -split '[\\/]') -contains '..') { Stop-Mark "기대 파일은 프로젝트 루트($($pj.root)) 기준 상대 경로만: $p" }
    $cur = $t.agents.PSObject.Properties[$a]
    if ($cur) { $cur.Value.expect = @(@($cur.Value.expect) + $p | Select-Object -Unique) }
    else { $t.agents | Add-Member -NotePropertyName $a -NotePropertyValue ([pscustomobject]@{ expect = @($p) }) }
  }
}
if ($State) {
  $cur = $t.agents.PSObject.Properties[$Agent]
  if (-not $cur) { $t.agents | Add-Member -NotePropertyName $Agent -NotePropertyValue ([pscustomobject]@{ expect = @() }); $cur = $t.agents.PSObject.Properties[$Agent] }
  $v = $cur.Value
  foreach ($k in 'mark','markAt','note') { if (-not $v.PSObject.Properties[$k]) { $v | Add-Member -NotePropertyName $k -NotePropertyValue $null } }
  if ($State -eq 'reset') { $v.mark = $null; $v.note = $null } else { $v.mark = $State; if ($Note) { $v.note = $Note } }
  $v.markAt = $now
}
if ($Close) { $t.closed = $true }

$tmp = "$file.tmp"
[IO.File]::WriteAllText($tmp, ($t | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding $false))
Move-Item -Force $tmp $file
$what = @(); if ($Open) { $what += '올림' }; if ($State) { $what += "$Agent=$State" }; if ($Close) { $what += '닫음' }
Write-Host "[진행판] $Project $Id — $($what -join ', ')"
