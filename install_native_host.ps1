param(
  [string]$ExtensionId = "jgcegnegoifbcokpipkogolkmodkcceb"
)

$ErrorActionPreference = "Stop"
$HostName = "com.xiaoyuzhou.desktop"

if ($ExtensionId -notmatch "^[a-p]{32}$") {
  throw "无效的 Chrome 扩展 ID：$ExtensionId"
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$SourceHost = Join-Path $ScriptDir "native_host.py"
if (-not (Test-Path $SourceHost)) {
  throw "缺少 Native Host：$SourceHost"
}

$PythonCommand = Get-Command python.exe -ErrorAction SilentlyContinue
$PythonPrefix = ""
if (-not $PythonCommand) {
  $PythonCommand = Get-Command py.exe -ErrorAction SilentlyContinue
  $PythonPrefix = "-3 "
}
if (-not $PythonCommand) {
  throw "未找到 Python 3。请先从 https://www.python.org/downloads/windows/ 安装，并勾选 Add Python to PATH。"
}

$InstallDir = Join-Path $env:LOCALAPPDATA "Xiaoyuzhou Desktop Native Host"
$HostScript = Join-Path $InstallDir "native_host.py"
$WorkerScript = Join-Path $InstallDir "local_asr_worker.py"
$Launcher = Join-Path $InstallDir "native-host.cmd"
$ManifestPath = Join-Path $InstallDir "$HostName.json"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Copy-Item $SourceHost $HostScript -Force
$SourceWorker = Join-Path $ScriptDir "local_asr_worker.py"
if (Test-Path $SourceWorker) {
  Copy-Item $SourceWorker $WorkerScript -Force
}

# 启动器用 .cmd 转发 stdin/stdout 给 Python，不编译任何二进制（避开 Add-Type 的 .NET 版本依赖）。
# native messaging 不传命令行参数，故无需 %*；路径含空格用双引号包裹；@echo off 防回显污染 stdio。
$PythonExe = $PythonCommand.Source
$LauncherLines = @(
  '@echo off',
  """$PythonExe"" $PythonPrefix""$HostScript"""
)
[IO.File]::WriteAllLines($Launcher, $LauncherLines, (New-Object Text.UTF8Encoding($false)))

$AllowedOrigins = @(
  "chrome-extension://jgcegnegoifbcokpipkogolkmodkcceb/",
  "chrome-extension://$ExtensionId/"
) | Sort-Object -Unique

if (Test-Path $ManifestPath) {
  try {
    $Existing = Get-Content $ManifestPath -Raw | ConvertFrom-Json
    $AllowedOrigins += @($Existing.allowed_origins)
    $AllowedOrigins = $AllowedOrigins |
      Where-Object { $_ -match "^chrome-extension://[a-p]{32}/$" } |
      Sort-Object -Unique
  } catch {
  }
}

$Manifest = @{
  name = $HostName
  description = "Xiaoyuzhou Desktop local file and API helper"
  path = $Launcher
  type = "stdio"
  allowed_origins = @($AllowedOrigins)
}
$ManifestJson = $Manifest | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText(
  $ManifestPath,
  $ManifestJson,
  (New-Object Text.UTF8Encoding($false))
)

$BrowserRegistries = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName"
)
foreach ($RegistryPath in $BrowserRegistries) {
  New-Item -Path $RegistryPath -Force | Out-Null
  Set-Item -Path $RegistryPath -Value $ManifestPath
}

Write-Host "本地助手已安装：$ManifestPath"
Write-Host "已加入扩展 ID：$ExtensionId"
Write-Host "请在 chrome://extensions 重新加载扩展。"
