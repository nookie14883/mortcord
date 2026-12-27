# Windows PowerShell. No installation, signing, upload or recursive file inclusion.
param([switch]$TestPaths)
$ErrorActionPreference = 'Stop'

function Test-UnsafeReleaseContent([byte[]]$Bytes, [string[]]$Directories) {
    if ($Bytes.Length -lt 2) { return $false }
    # Mortcord accepts the invitation payload with or without a URL prefix.
    # IsMatch does not capture sensitive text in PowerShell's automatic $Matches.
    $secret = '(?i)(?<![0-9a-f])[0-9a-f]{32}\.[0-9a-f]{64}|' +
              '-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|' +
              'gh[pousr]_[a-z0-9]{36}|github_pat_[a-z0-9_]{64}'
    $paths = foreach ($dir in $Directories) {
        if ($dir) { $dir.Replace('\','/').Replace('//','/').TrimEnd('/') }
    }
    # UTF-16LE strings can start at either byte alignment in a PE image.
    foreach ($offset in -1,0,1) {
        $text = if ($offset -lt 0) { [Text.Encoding]::UTF8.GetString($Bytes) }
                else { [Text.Encoding]::Unicode.GetString($Bytes,$offset,$Bytes.Length-$offset) }
        if ([regex]::IsMatch($text,$secret)) { return $true }
        $text = $text.Replace('\','/')
        if ($text -match '(?:[a-z]:/|(?<![a-z0-9_.-])/)[^\x00-\x1f]{1,2048}\.pdb\b') { return $true }
        $text = $text.Replace('//','/')
        foreach ($path in $paths) {
            if ($text.IndexOf($path,[StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
        }
    }
    return $false
}
if ($TestPaths) {
    $dirs = 'D:\work\demo','C:\Profiles\Tester','D:\cargo','E:\rustup'
    $invite = ('a'*32) + '.' + ('b'*64)
    $samples = 'd:/WORK/demo/src/main.rs','C:\\Profiles\\Tester\\file','D:\cargo\registry','E:/rustup/bin',
               'F:\symbols\app.PDB','//server/symbols/app.pdb'
    $samples += $invite,("mortcord://join/#$invite"),("https://example.invalid/#join/$invite"),
               ('-----BEGIN '+'PRIVATE KEY-----'),('-----BEGIN '+'OPENSSH PRIVATE KEY-----'),
               ('ghp_'+('x'*36)),('ghs_'+('Y'*36)),('github_pat_'+('a'*22)+'_'+('B'*59))
    $safe = 'src/main.rs mortcord.pdb -----BEGIN PUBLIC KEY----- ghp_example github_pat_example ' +
            'mortcord://join/#' + ('a'*32) + ' SHA256 ' + ('b'*64) + ' #join/<code>.<key>'
    foreach ($encoding in [Text.Encoding]::UTF8,[Text.Encoding]::Unicode) {
        if (Test-UnsafeReleaseContent ($encoding.GetBytes($safe)) $dirs) { throw 'Unexpected release check match' }
        foreach ($sample in $samples) {
            $bytes = $encoding.GetBytes($sample)
            if (!(Test-UnsafeReleaseContent $bytes $dirs) -or !(Test-UnsafeReleaseContent (@(1)+$bytes) $dirs)) {
                throw 'Expected an unsafe release sample to be blocked'
            }
        }
    }
    Write-Output 'OK: release path and secret checks'
    return
}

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
$dirs = @($root,$env:USERPROFILE,$env:CARGO_HOME,$env:RUSTUP_HOME)
$checks = @($files.Values)
$notes = "dist\release-$version.md"
if (Test-Path -LiteralPath 'dist') {
    if ((Get-Item -LiteralPath 'dist' -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid dist directory' }
    if (Test-Path -LiteralPath $notes) {
        if ((Get-Item -LiteralPath $notes -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid release notes' }
        $checks += $notes
    }
}
foreach ($item in $checks) {
    if ($item.StartsWith('target\webview-sdk\')) { continue } # exact SDK hashes verified above
    $bytes = [IO.File]::ReadAllBytes((Join-Path $root $item))
    if (Test-UnsafeReleaseContent $bytes $dirs) {
        throw "Local build path or possible secret in $item. Check the release files before packaging."
    }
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
