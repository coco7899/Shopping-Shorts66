param(
    [string]$ChatId = $env:CODEX_THREAD_ID,
    [string]$CurrentUrl
)

$ErrorActionPreference = 'Stop'
if ($ChatId -notmatch '^[a-zA-Z0-9_-]{1,96}$') { throw '현재 채팅 ID를 확인할 수 없습니다.' }

$skill = Split-Path $PSScriptRoot -Parent
$parent = Split-Path $skill -Parent
$grandparent = Split-Path $parent -Parent
$project = if ((Split-Path $parent -Leaf) -eq '샤오홍슈' -and
    (Split-Path $grandparent -Leaf) -eq '콘텐츠제작') {
    $parent
} elseif ((Split-Path $parent -Leaf) -eq 'skills' -and (Split-Path $grandparent -Leaf) -in '.agents', '.codex') {
    Split-Path $grandparent -Parent
} else {
    (Get-Location).Path
}
$sessions = Join-Path $project '작업세션'
$directory = Join-Path $sessions $ChatId

function Get-LocalEditorUrl([string]$url) {
    if ($url -match '^http://127\.0\.0\.1:([0-9]{1,5})/(?:#workflow-title)?$') {
        $port = [int]$Matches[1]
        if ($port -ge 1 -and $port -le 65535) { return "http://127.0.0.1:$port/" }
    }
}

function Read-PreviewUrl([string]$folder) {
    $file = Join-Path $folder 'preview-url.txt'
    if ([IO.File]::Exists($file)) { Get-LocalEditorUrl ([IO.File]::ReadAllText($file).Trim()) }
}

$visited = @{}
while (-not $visited.ContainsKey($directory)) {
    $visited[$directory] = $true
    $link = Join-Path $directory 'next-session.txt'
    if (-not [IO.File]::Exists($link)) { break }
    $name = [IO.File]::ReadAllText($link).Trim()
    if ($name -notmatch '^쇼츠-[a-zA-Z0-9_-]+$') { break }
    $target = Join-Path $sessions $name
    if (-not [IO.File]::Exists((Join-Path $target 'workflow.json'))) { break }
    $directory = $target
}

$tabUrl = Get-LocalEditorUrl $CurrentUrl
$url = Read-PreviewUrl $directory
if ($tabUrl -and $tabUrl -ne $url -and [IO.Directory]::Exists($sessions)) {
    foreach ($candidate in [IO.Directory]::EnumerateDirectories($sessions)) {
        if ((Read-PreviewUrl $candidate) -eq $tabUrl) {
            $directory = $candidate
            $url = $tabUrl
            break
        }
    }
}

if (-not ('System.Net.Http.HttpClient' -as [type])) { Add-Type -AssemblyName System.Net.Http }
$handler = [Net.Http.HttpClientHandler]::new()
$handler.UseProxy = $false
$http = [Net.Http.HttpClient]::new($handler)
$currentWindowsUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name.Split('\')[-1]
$voiceRuntimeRestricted = $currentWindowsUser -eq 'CodexSandboxOffline'

function Test-LegacyEditorRuntime([string]$address) {
    if ($voiceRuntimeRestricted) { return $false }
    try {
        $listener = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort ([uri]$address).Port -State Listen -ErrorAction Stop | Select-Object -First 1
        $process = Get-CimInstance Win32_Process -Filter ('ProcessId={0}' -f $listener.OwningProcess) -ErrorAction Stop
        $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwner -ErrorAction Stop
        return $owner.ReturnValue -eq 0 -and $owner.User -eq $currentWindowsUser
    } catch { return $false }
}

function Test-Editor([string]$address, [int]$timeout = 220) {
    if (-not $address) { return $false }
    $cancel = [Threading.CancellationTokenSource]::new($timeout)
    try {
        $response = $http.GetAsync($address + 'workflow.json', $cancel.Token).GetAwaiter().GetResult()
        try {
            if (-not $response.IsSuccessStatusCode) { return $false }
            $state = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
            if ($null -eq $state.stages) { return $false }
            if ($state.stages.production -eq 'active') { return $true }
            if ($response.Headers.Contains('X-Shopping-Shorts-Voice-Runtime')) {
                return $response.Headers.GetValues('X-Shopping-Shorts-Voice-Runtime') -contains 'standard'
            }
            return Test-LegacyEditorRuntime $address
        } finally { $response.Dispose() }
    } catch { return $false }
    finally { $cancel.Dispose() }
}

function Write-EditorUrl([string]$address) {
    @{ url = $address + '#workflow-title'; reuseTab = $address -eq $tabUrl } | ConvertTo-Json -Compress
}

try {
    if (Test-Editor $url) { Write-EditorUrl $url; return }
    if ($voiceRuntimeRestricted) {
        @{ requiresVoiceRuntime = $true; reuseTab = $false } | ConvertTo-Json -Compress
        return
    }
    [void][IO.Directory]::CreateDirectory($directory)
    $lock = $null
    $waited = $false
    try {
        for ($attempt = 0; $attempt -lt 70 -and -not $lock; $attempt++) {
            try {
                $lock = [IO.File]::Open((Join-Path $directory '.editor-start.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
            } catch [IO.IOException] {
                $waited = $true
                Start-Sleep -Milliseconds 50
            }
        }
        if (-not $lock) { throw '편집기가 시작되는 중입니다. 잠시 뒤 66을 다시 입력해 주세요.' }
        $latest = Read-PreviewUrl $directory
        if (($waited -or $latest -ne $url) -and (Test-Editor $latest)) { Write-EditorUrl $latest; return }

        $node = (Get-Command node -ErrorAction Stop).Source
        $assets = Join-Path $skill 'assets'
        $stateFile = Join-Path $directory 'workflow.json'
        if (-not [IO.File]::Exists($stateFile)) {
            & $node (Join-Path $assets 'update-workflow.cjs') $directory 'source-needed' | Out-Null
            if ($LASTEXITCODE) { throw '쇼츠 작업 세션을 만들지 못했습니다.' }
        }
        $port = if ($latest) { ([uri]$latest).Port } else { 0 }
        if ($port -and [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains $port) {
            if (Test-Editor $latest 600) { Write-EditorUrl $latest; return }
            $port = 0
        }
        $preview = Join-Path $directory 'preview-url.txt'
        $previousWrite = [IO.File]::GetLastWriteTimeUtc($preview)
        $script = Join-Path $assets 'open-editor.cjs'
        $process = Start-Process -FilePath $node -ArgumentList ('"{0}" "{1}" {2}' -f $script, $directory, $port) -WindowStyle Hidden -PassThru
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ($timer.ElapsedMilliseconds -lt 3500 -and -not $process.HasExited) {
            if ([IO.File]::GetLastWriteTimeUtc($preview) -gt $previousWrite) {
                $ready = Read-PreviewUrl $directory
                if (Test-Editor $ready) { Write-EditorUrl $ready; return }
            }
            Start-Sleep -Milliseconds 35
        }
        throw '쇼츠 편집기 응답을 확인할 수 없습니다.'
    } finally {
        if ($lock) { $lock.Dispose() }
    }
} finally { $http.Dispose() }
