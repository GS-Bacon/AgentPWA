# GitHub の使い捨て Windows 環境でのみ実行する。利用者の PC にテスト用の登録を作らない。
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$IsWindows) {
    throw 'GitHub-hosted Windows runner required'
}
$version = $env:VERSION
$payload = (Resolve-Path dist/AgentPWA).Path
$out = (Resolve-Path dist/release).Path
$build = Join-Path $env:RUNNER_TEMP 'installer-test'
$target = Join-Path $env:LOCALAPPDATA 'Programs\AgentPWA'
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'AgentPWA'
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'AgentPWA Hub.cmd'
$reg = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\GS-Bacon.AgentPWA_is1'
foreach ($name in @($target, $menu, $startup, $reg, $build)) {
    if (Test-Path -LiteralPath $name) { throw "既存の登録があります $name" }
}
New-Item -ItemType Directory -Path $build | Out-Null
$flags = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-')
function Invoke-Setup([string]$File, [string[]]$Options = $flags, [switch]$ExpectLocked) {
    $job = Start-Process -FilePath $File -ArgumentList $Options -Wait -PassThru
    if ($ExpectLocked -and $File -eq $installer -and $job.ExitCode -eq 0) { throw '使用中の更新を検出できませんでした' }
    if (!$ExpectLocked -and $job.ExitCode -ne 0) { throw "$File failed ($($job.ExitCode))" }
}
# コンパイラを固定し、検証後に一時ディレクトリに導入する。
$tool = Join-Path $build 'innosetup.exe'
Invoke-WebRequest 'https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe' -OutFile $tool
if ((Get-FileHash $tool -Algorithm SHA256).Hash -ne 'a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c') {
    throw 'Inno Setup SHA256 mismatch'
}
Invoke-Setup $tool ($flags + @("/DIR=`"$build\compiler`"", '/CURRENTUSER'))
function New-Installer([string]$Number, [string]$Source, [string]$Directory) {
    & "$build\compiler\ISCC.exe" /Qp "/DVersion=$Number" "/DPayload=$Source" "/DDestination=$Directory" "$PSScriptRoot\windows.iss"
    if ($LASTEXITCODE) { throw 'インストーラーの作成に失敗しました' }
}
New-Installer $version $payload $out
$installer = Join-Path $out "AgentPWA-$version-windows-x64-Setup.exe"
$uninstaller = Join-Path $target 'unins000.exe'
function Test-InstalledFiles {
    if ((Get-ItemPropertyValue -LiteralPath $reg -Name DisplayVersion) -ne $version) { throw '版の登録が一致しません' }
    foreach ($file in Get-ChildItem -LiteralPath $payload -Recurse -File) {
        $installed = Join-Path $target ([IO.Path]::GetRelativePath($payload, $file.FullName))
        if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath $installed).Hash) {
            throw "配布物と異なります $installed"
        }
    }
    foreach ($link in @('AgentPWA.lnk', 'AgentPWA Setup.lnk')) {
        if (!(Test-Path -LiteralPath "$menu\$link")) { throw "起動用リンクがありません $link" }
    }
}
function Test-Uninstalled {
    foreach ($name in @($reg, $uninstaller, "$target\runtime\node.exe", "$menu\AgentPWA.lnk", "$menu\AgentPWA Setup.lnk")) {
        if (Test-Path -LiteralPath $name) { throw "登録の解除に失敗しました $name" }
    }
}
# 新規導入と実行中の保護。検証に使う専用プロセスだけを終了する。
Invoke-Setup $installer
Test-InstalledFiles
node "$PSScriptRoot\smoke.mjs" $target
if ($LASTEXITCODE) { throw 'インストール後の起動検査に失敗しました' }
$busy = Start-Process -FilePath "$target\runtime\node.exe" -ArgumentList '-e','setTimeout(()=>{},180000)' -PassThru
try {
    $stamp = (Get-Item -LiteralPath "$target\version.json").LastWriteTimeUtc
    Invoke-Setup $installer -ExpectLocked
    Invoke-Setup $uninstaller -ExpectLocked
    if ($busy.HasExited -or (Get-Item -LiteralPath "$target\version.json").LastWriteTimeUtc -ne $stamp) { throw '使用中の処理が変更されました' }
    Test-InstalledFiles
} finally {
    if (!$busy.HasExited) { $busy.Kill(); $busy.WaitForExit() }
}
Set-Content -LiteralPath $startup -Value 'rem another installation' -Encoding ascii
Invoke-Setup $uninstaller
Test-Uninstalled
if ((Get-Content -LiteralPath $startup -Raw).Trim() -ne 'rem another installation') { throw '別の登録が変更されました' }

# 配布初版なので旧版の登録をテスト用に作り、新版に入れ替えてから削除する。
$old = New-Item -ItemType Directory -Path "$build\old"
Set-Content "$old\version.json" '{"version":"0.0.0"}'
New-Installer '0.0.0' $old.FullName $build
Invoke-Setup "$build\AgentPWA-0.0.0-windows-x64-Setup.exe"
$keep = Join-Path $target 'user-file.txt'
Set-Content -LiteralPath $keep -Value 'keep'
$lines = @('@echo off', 'chcp 65001 >nul', 'setlocal DisableDelayedExpansion',
    ('cd /d "' + $target.Replace('%', '%%') + '" || exit /b 1'),
    'start "AgentPWA Hub" /min "runtime\node.exe" packages\hub\dist\main.mjs')
Set-Content -LiteralPath $startup -Value $lines -Encoding utf8NoBOM
Invoke-Setup $installer
Test-InstalledFiles
if (!(Test-Path -LiteralPath $startup)) { throw '更新中に自動起動設定が失われました' }
Invoke-Setup $uninstaller
Test-Uninstalled
if ((Test-Path -LiteralPath $startup) -or (Get-Content -LiteralPath $keep -Raw).Trim() -ne 'keep') {
    throw '自動起動の解除とデータ保持の検査に失敗しました'
}
Write-Output '新規導入・起動・使用中の保護・上書き更新・アンインストールを確認'
