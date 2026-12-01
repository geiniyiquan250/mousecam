param([Parameter(Mandatory=$true)][string]$Executable)
$ErrorActionPreference = 'Stop'
$expected = '203A2092EB11E32241A32038E8385258BC4AB4F6271047C5529EFBB5E042624E'
$source = (Get-Item -LiteralPath $Executable).FullName
if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne $expected) {
    throw 'Expected the FFmpeg build listed in THIRD_PARTY.md. SHA-256 mismatch.'
}
$dist = Join-Path (Split-Path -Parent $PSScriptRoot) 'dist'
$target = Join-Path $dist 'ffmpeg.exe'
if ($source -ne $target) {
    [void][IO.Directory]::CreateDirectory($dist)
    Copy-Item -LiteralPath $source -Destination $target -Force
}
Write-Output "Prepared $target"
