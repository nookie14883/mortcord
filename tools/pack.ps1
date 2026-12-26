# Windows PowerShell. No installation, signing, upload or recursive file inclusion.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
if ($root -ne (Get-Location).Path) { throw 'Run this script from the Mortcord root.' }
function Get-PackageDigest([string]$Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($Path))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
$files = [ordered]@{
    'Mortcord.exe' = 'target\release\mortcord.exe'
    'WebView2Loader.dll' = 'target\webview-sdk\WebView2Loader.dll'
    'WebView2-LICENSE.txt' = 'target\webview-sdk\LICENSE.txt'
    'LICENSE.txt' = 'LICENSE.txt'
    'TESTING.txt' = 'docs\TESTING.txt'
    'windows-sys-and-windows-link-LICENSE.txt' = 'windows-sys-and-windows-link-LICENSE.txt'
}
foreach ($item in $files.Values) {
    $part = $root
    foreach ($segment in $item.Split('\')) {
        $part = Join-Path $part $segment
        if ((Get-Item -LiteralPath $part).Attributes -band [IO.FileAttributes]::ReparsePoint) {throw "Unexpected link $item"}
    }
}
if ((Get-PackageDigest "$root\target\webview-sdk\WebView2Loader.dll") -ne '4cd3ffd5f52122432b6537b360c2317f96650928c927bb3caa59d5807da573a9' -or
    (Get-PackageDigest "$root\target\webview-sdk\LICENSE.txt") -ne '0af8f1b807512aae39c2ac1aa4d0cae65cabecb6fd554b8439a5162a0d6eca55') {
    throw 'Unexpected WebView2 SDK files'
}
$exe = Join-Path $root $files['Mortcord.exe']
$version = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe).FileVersion
if ($version -notmatch '^\d+\.\d+\.\d+$') {throw 'Expected a release EXE'}
$manifest = [IO.File]::ReadAllText("$root\Cargo.toml")
if (!$manifest.Contains(('version = "{0}"' -f $version)) -or
    ![IO.File]::ReadAllText("$root\docs\TESTING.txt").StartsWith("Mortcord $version ")) {
    throw 'Version mismatch. Check Cargo.toml, TESTING.txt and the release build.'
}
$binary = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($exe))
if (!$env:MORTCORD_BETA_ORIGIN -or $env:MORTCORD_BETA_ORIGIN -notmatch '^https://[a-zA-Z0-9.-]+(:\d+)?$' -or
    !$binary.Contains($env:MORTCORD_BETA_ORIGIN) -or $binary -match 'VCRUNTIME140\.dll') {
    throw 'Expected a portable beta build with the same MORTCORD_BETA_ORIGIN as the build command.'
}
$dir = [IO.Directory]::CreateDirectory((Join-Path $root 'dist'))
if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid dist directory' }
$name = "Mortcord-$version-win-x64.zip"
$zip = Join-Path $dir.FullName $name
$update = Join-Path $dir.FullName "Mortcord-$version-win-x64.exe"
$aliasDir = [IO.Directory]::CreateDirectory((Join-Path $dir.FullName $version))
if ($aliasDir.Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Invalid release directory'}
$stable = Join-Path $aliasDir.FullName 'Mortcord-Windows-x64.zip'
if ([IO.File]::Exists($stable)) {throw 'Stable ZIP already exists'}
if ([IO.File]::Exists($update) -or (Get-Item -LiteralPath $exe).Length -gt 16MB) {throw 'Check update EXE'}
if ([IO.File]::Exists("$zip.sha256")) {throw 'Release digest already exists'}
$archive = [IO.Compression.ZipFile]::Open($zip,'Create')
try {
    foreach ($pair in $files.GetEnumerator()) {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,(Join-Path $root $pair.Value),$pair.Key)
    }
} finally { $archive.Dispose() }
$archive = [IO.Compression.ZipFile]::OpenRead($zip)
try {
    if ($archive.Entries.Count -ne $files.Count) {throw 'Unexpected ZIP contents'}
    foreach ($pair in $files.GetEnumerator()) {
        $stream = $archive.GetEntry($pair.Key).Open()
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','')
            if ($actual -ne (Get-PackageDigest (Join-Path $root $pair.Value))) { throw "ZIP mismatch $($pair.Key)" }
        } finally { $sha.Dispose(); $stream.Dispose() }
    }
} finally { $archive.Dispose() }
$digest = Get-PackageDigest $zip
$stream = [IO.File]::Open("$zip.sha256",'CreateNew','Write','None')
try {
    $bytes = [Text.Encoding]::ASCII.GetBytes("$digest  $name" + [Environment]::NewLine)
    $stream.Write($bytes,0,$bytes.Length)
} finally { $stream.Dispose() }
Write-Output "$name $digest"
[IO.File]::Copy($zip,$stable,$false)
if ((Get-PackageDigest $stable) -ne $digest) {throw 'Windows download mismatch'}
[IO.File]::Copy($exe,$update,$false)
$updateDigest = Get-PackageDigest $update
if ($updateDigest -ne (Get-PackageDigest $exe)) {throw 'Update EXE mismatch'}
Write-Output "Mortcord-$version-win-x64.exe $updateDigest"
