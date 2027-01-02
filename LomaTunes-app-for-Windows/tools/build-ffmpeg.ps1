# Build the minimal FFmpeg that ships inside LomaTunes for Windows
# from the pinned official source tarball, and stage it into the
# distribution folder.
#
# Why FFmpeg ships at all: the videoclip path downloads a video-only
# MP4 and an audio-only M4A with the embedded Python provider and
# remuxes them (stream copy, no re-encode) into one local MP4 for
# the WebView2 clip surface. See docs/windows-mp4-videoclip.md.
# That job needs almost nothing of FFmpeg. The same binary is also
# the LomaAudioEngine decoder (Testing opt-in audio), which needs
# network (http/https via Windows schannel TLS), the audio
# demuxers/decoders YouTube serves (AAC in MP4, Opus/Vorbis in
# WebM/Ogg, MP3/FLAC/WAV for local files) and f32le PCM output
# on stdout (the pipe protocol: output '-' is not the file
# protocol).
# So instead of a ~70 MB prebuilt bundle this script compiles a
# minimal static ffmpeg.exe (no DLLs) from source with everything
# else disabled. No ffprobe/ffplay, no GPL/nonfree components.
# The result is LGPL-2.1-or-later; see docs/ffmpeg-license.md.
#
# The pin (version, tarball URL, size, SHA-256, configure flags)
# lives in installer/ffmpeg-payload.json. The tarball is cached in
# -CacheDir and its SHA-256 is verified on every build before
# anything is extracted. CI additionally caches the staged
# dist/LomaTunes/ffmpeg folder keyed by the pin + this script, so
# most builds skip compiling entirely: when a staged ffmpeg.exe is
# already present and passes the hash/version/license/notice gate,
# this script only re-runs the smokes (use -Force to rebuild
# anyway). A fresh build is gated and smoked in the build tree
# BEFORE the staged folder is touched, then swapped in with the
# previous folder kept as a rollback until the swapped copy
# verifies, so a bad build never overwrites a good staged one.
#
# Toolchain: MSYS2 mingw64 gcc (C:\msys64 on the GitHub Windows
# runner). If gcc/make/xz are missing they are installed with
# pacman; nothing else on the machine is touched.
#
# Usage (Windows):
#   .\tools\build-ffmpeg.ps1 [-Destination dist\LomaTunes\ffmpeg]
#                            [-CacheDir <dir>] [-Force] [-SkipSmoke]
[CmdletBinding()]
param(
  [string]$Destination = (Join-Path $PSScriptRoot '..\dist\LomaTunes\ffmpeg'),
  [string]$CacheDir = (Join-Path ([IO.Path]::GetTempPath()) 'lomatunes-ffmpeg-cache'),
  [string]$PayloadJson = (Join-Path $PSScriptRoot '..\installer\ffmpeg-payload.json'),
  [string]$FixtureDir = (Join-Path $PSScriptRoot 'ffmpeg-test'),
  [string]$MsysRoot = 'C:\msys64',
  [switch]$Force,
  [switch]$SkipSmoke
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 may default to TLS 1.0; ffmpeg.org needs 1.2+.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Windows-only configure additions on top of the pinned flags:
# mingw64 target, fully static so ffmpeg.exe imports only Windows
# system DLLs (verified with objdump below when available).
$script:WindowsConfigureFlags = @(
  '--target-os=mingw64',
  '--arch=x86_64',
  '--extra-cflags=-static',
  '--extra-ldflags=-static'
)

function Get-Sha256([string]$Path) {
  (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Quote-Arg([string]$Value) {
  if ($Value -match '[\s"]') { '"' + ($Value -replace '"', '\"') + '"' } else { $Value }
}

# Run a process capturing stdout+stderr without PowerShell turning
# stderr progress output into terminating errors.
function Invoke-Captured([string]$Exe, [string[]]$Arguments, [hashtable]$Env) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe
  $psi.Arguments = ($Arguments | ForEach-Object { Quote-Arg $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  if ($Env) { foreach ($k in $Env.Keys) { $psi.EnvironmentVariables[$k] = $Env[$k] } }
  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdout = $proc.StandardOutput.ReadToEndAsync()
  $stderr = $proc.StandardError.ReadToEndAsync()
  $proc.WaitForExit()
  @{ ExitCode = $proc.ExitCode; Output = ($stdout.Result + $stderr.Result) }
}

function Invoke-FFmpeg([string]$Exe, [string[]]$Arguments) {
  Invoke-Captured $Exe $Arguments $null
}

# Run FFmpeg capturing stdout as raw bytes: the engine consumes
# f32le PCM from stdout ('-' output, pipe protocol), so the smoke
# must prove that exact byte stream, not a file the muxer wrote.
# Invoke-Captured decodes stdout as text and would corrupt PCM.
function Invoke-FFmpegStdoutBytes([string]$Exe, [string[]]$Arguments) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe
  $psi.Arguments = ($Arguments | ForEach-Object { Quote-Arg $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  $ms = New-Object System.IO.MemoryStream
  $copy = $proc.StandardOutput.BaseStream.CopyToAsync($ms)
  $stderr = $proc.StandardError.ReadToEndAsync()
  $proc.WaitForExit()
  $copy.Wait()
  @{ ExitCode = $proc.ExitCode; Bytes = $ms.ToArray(); Stderr = $stderr.Result }
}

function Test-StdoutPcm($Run, [string]$Label) {
  $bytes = $Run.Bytes
  if ($Run.ExitCode -ne 0) {
    throw "FFmpeg $Label stdout PCM smoke failed (exit $($Run.ExitCode)):`n$($Run.Stderr)"
  }
  # 1 s fixture at 48 kHz stereo f32le; require at least half of
  # it, whole stereo frames only (8 bytes), and non-silent audio.
  if ($bytes.Length -lt 48000 * 2 * 4 * 0.5 -or $bytes.Length % 8 -ne 0) {
    throw "FFmpeg $Label stdout PCM smoke produced $($bytes.Length) bytes (not whole 48 kHz stereo f32le frames):`n$($Run.Stderr)"
  }
  if (-not ($bytes | Where-Object { $_ -ne 0 } | Select-Object -First 1)) {
    throw "FFmpeg $Label stdout PCM smoke produced only silence."
  }
  Write-Host "[ffmpeg] $Label stdout PCM smoke passed: $($bytes.Length) bytes of f32le 48kHz stereo PCM on stdout."
}

# MSYS2 bash (mingw64 environment). -Stream lets long builds print
# live into the CI log instead of buffering for minutes.
function Invoke-MsysBash([string]$Script, [switch]$Stream) {
  # bash -lc does not reliably put /mingw64/bin on PATH on the
  # runner (pacman installed gcc, command -v still failed).
  $Script = 'export PATH=/mingw64/bin:/usr/bin:/bin; ' + $Script
  $bash = Join-Path $MsysRoot 'usr\bin\bash.exe'
  if (-not (Test-Path -LiteralPath $bash)) {
    throw "MSYS2 bash not found at $bash. Install MSYS2 (https://www.msys2.org) or pass -MsysRoot; the GitHub Windows runner ships it at C:\msys64."
  }
  $procEnv = @{ MSYSTEM = 'MINGW64'; CHERE_INVOKING = '1' }
  if ($Stream) {
    $oldMsystem = $env:MSYSTEM; $oldChere = $env:CHERE_INVOKING
    $env:MSYSTEM = 'MINGW64'; $env:CHERE_INVOKING = '1'
    try {
      $proc = Start-Process $bash -ArgumentList @('-lc', (Quote-Arg $Script)) -NoNewWindow -Wait -PassThru
    } finally {
      $env:MSYSTEM = $oldMsystem; $env:CHERE_INVOKING = $oldChere
    }
    if ($proc.ExitCode -ne 0) {
      throw "MSYS2 command failed (exit $($proc.ExitCode)): $Script"
    }
    return @{ ExitCode = 0; Output = '' }
  }
  Invoke-Captured $bash @('-lc', $Script) $procEnv
}

function ConvertTo-MsysPath([string]$Path) {
  $full = [IO.Path]::GetFullPath($Path)
  '/' + $full.Substring(0, 1).ToLowerInvariant() + ($full.Substring(2) -replace '\\', '/')
}

# Version + license gate shared by the cache fast path and a fresh
# build. Returns the version/configuration lines for the notice.
function Test-FFmpegGate([string]$Exe, $Pin) {
  $run = Invoke-FFmpeg $Exe @('-version')
  if ($run.ExitCode -ne 0 -or $run.Output -notmatch 'ffmpeg version') {
    throw "ffmpeg.exe -version failed (exit $($run.ExitCode)):`n$($run.Output)"
  }
  if ($run.Output -notmatch [regex]::Escape($Pin.version)) {
    throw "ffmpeg.exe is not version $($Pin.version):`n$($run.Output)"
  }
  if ($run.Output -match '--enable-gpl' -or $run.Output -match '--enable-nonfree') {
    throw "ffmpeg.exe is a GPL/nonfree build and must not ship:`n$($run.Output)"
  }
  $lines = $run.Output -split "`r?`n"
  $config = ($lines | Where-Object { $_ -match '^\s*configuration:' } | Select-Object -First 1)
  # A staged build from an older pin (e.g. before the audio-engine
  # decoders/network were added) must not pass the fast path: every
  # pinned configure flag has to be in the configuration line.
  # FFmpeg rewrites list flags in that line (a pinned
  # --enable-demuxer=mov,matroska,... does not survive verbatim),
  # so list flags are checked component by component against the
  # union of that kind's components in the configuration line.
  foreach ($flag in @($Pin.configureFlags)) {
    $present = $false
    if ($config -and $flag -match '^(--enable-[a-z]+)=(.+)$') {
      $kind = $Matches[1]
      $wanted = $Matches[2] -split ','
      $have = @()
      # Configuration line single-quotes list values:
      # --enable-demuxer='mov,matroska,...'
      foreach ($m in [regex]::Matches($config, [regex]::Escape($kind) + "='?([A-Za-z0-9_,]+)'?")) {
        $have += $m.Groups[1].Value -split ','
      }
      $present = @($wanted | Where-Object { $have -notcontains $_ }).Count -eq 0
    } elseif ($config) {
      $present = $config -match [regex]::Escape($flag)
    }
    if (-not $present) {
      Write-Host "[ffmpeg] configuration line: $config"
      throw "ffmpeg.exe was built without pinned flag '$flag' (stale staged build); rebuilding."
    }
  }
  # Configuration line is not proof: configure can silently drop
  # https/tls when the TLS backend is not detected. Ask the actual
  # binary which protocols it carries (root cause of the Testing
  # AVERROR_PROTOCOL_NOT_FOUND failures).
  $proto = Invoke-FFmpeg $Exe @('-hide_banner', '-protocols')
  if ($proto.ExitCode -ne 0) {
    throw "ffmpeg.exe -protocols failed (exit $($proto.ExitCode)):`n$($proto.Output)"
  }
  # pipe is load-bearing: the engine's PCM output is '-' (stdout),
  # which FFmpeg opens through the pipe protocol; without it every
  # decode dies at output init with PROTOCOL_NOT_FOUND even though
  # https input works.
  foreach ($needed in @('https', 'tls', 'http', 'tcp', 'file', 'crypto', 'pipe')) {
    if ($proto.Output -notmatch "(?m)^\s+$needed\s*$") {
      throw "ffmpeg.exe lacks protocol '$needed' (stale/incomplete build); protocols:`n$($proto.Output)"
    }
  }
  # Same for the output format: '-f f32le' needs the pcm_f32le
  # muxer component in the binary, not just in the pin.
  $formats = Invoke-FFmpeg $Exe @('-hide_banner', '-formats')
  if ($formats.ExitCode -ne 0 -or $formats.Output -notmatch '(?m)^\s*[D ]E\s+f32le\s') {
    throw "ffmpeg.exe lacks the f32le output format (pcm_f32le muxer); formats:`n$($formats.Output)"
  }
  # Component gate on the binary's own lists, not the
  # configuration line: configure can silently drop a component
  # whose dependency it failed to detect. The videoclip remux
  # needs the mov demuxer (its list line is the comma group
  # 'mov,mp4,m4a,...'), the mp4 muxer, the aac decoder and the
  # aac_adtstoasc bitstream filter; the audio engine additionally
  # needs the pcm_f32le encoder. There is no parser list surface
  # ('-parsers' is not an ffmpeg option), so the h264/aac parsers
  # are proven by the pinned-flag component check above plus the
  # remux smoke, which cannot pass without them.
  $componentLists = @(
    @{ Args = @('-hide_banner', '-demuxers'); Name = 'mov demuxer'
       Pattern = '(?m)^\s*D\s+mov(,|\s)' },
    @{ Args = @('-hide_banner', '-muxers'); Name = 'mp4 muxer'
       Pattern = '(?m)^\s*E\s+mp4\s' },
    @{ Args = @('-hide_banner', '-muxers'); Name = 'f32le muxer'
       Pattern = '(?m)^\s*E\s+f32le\s' },
    @{ Args = @('-hide_banner', '-decoders'); Name = 'aac decoder'
       Pattern = '(?m)^\s*A\S*\s+aac\s' },
    @{ Args = @('-hide_banner', '-encoders'); Name = 'pcm_f32le encoder'
       Pattern = '(?m)^\s*A\S*\s+pcm_f32le\s' },
    @{ Args = @('-hide_banner', '-bsfs'); Name = 'aac_adtstoasc bitstream filter'
       Pattern = '(?m)^\s*aac_adtstoasc\s*$' }
  )
  foreach ($component in $componentLists) {
    $list = Invoke-FFmpeg $Exe $component.Args
    if ($list.ExitCode -ne 0 -or $list.Output -notmatch $component.Pattern) {
      throw "ffmpeg.exe lacks the $($component.Name) component (stale/incomplete build); $($component.Args[-1]):`n$($list.Output)"
    }
  }
  @{
    VersionLine = ($lines | Select-Object -First 1).Trim()
    ConfigLine  = if ($config) { $config.Trim() } else { '' }
    Protocols   = (($proto.Output -split "`r?`n") | ForEach-Object { $_.Trim() } |
      Where-Object { $_ -match '^[a-z0-9_]+$' }) -join ','
  }
}

# The notice that ships next to the binary. It must describe
# BOTH jobs FFmpeg does in the app -- the videoclip remux and the
# LomaAudioEngine decoding -- and the full component set a
# replacement build needs; the old text claimed remux-only, so a
# user replacing ffmpeg.exe per the notice broke audio playback.
function Get-FFmpegNotice($Pin, [string[]]$AllFlags, $Gate) {
  @"
FFmpeg -- third-party component bundled with LomaTunes for Windows
==================================================================

LomaTunes uses FFmpeg as a separate program in this "ffmpeg"
folder; LomaTunes itself is not linked against it. It does two
jobs:

1. Videoclip remux: stream-copy (no re-encoding) a downloaded
   video-only MP4 and audio-only M4A into a single local MP4 for
   playback.
2. Audio decoding: the LomaAudioEngine spawns ffmpeg.exe to
   decode audio streams (HTTPS via Windows schannel TLS, AAC in
   MP4, Opus/Vorbis in WebM/Ogg, MP3/FLAC/WAV) into raw f32le PCM
   on stdout, which the engine plays.

Version:        FFmpeg $($Pin.version), minimal static build
License:        $($Pin.license) -- see LICENSE.txt in this folder.
Source code:    $($Pin.sourceUrl)
                SHA-256 $($Pin.sha256)
                (the official release tarball is the corresponding
                source for this binary; it was built unmodified
                with the configuration below by
                tools/build-ffmpeg.ps1 in the LomaTunes repository.)

Configure:      $($AllFlags -join ' ')

$($Gate.VersionLine)
$($Gate.ConfigLine)

Replacing FFmpeg: you may replace ffmpeg.exe in this folder with
your own build, or point LomaTunes at another ffmpeg.exe by
setting the environment variable LOMATUNES_FFMPEG_PATH to its
full path. A replacement needs everything both jobs use: the mov
demuxer, the mp4 and pcm_f32le muxers, the h264/aac parsers, the
aac_adtstoasc bitstream filter, network protocols
(file/http/https/tcp/tls/crypto/pipe) with a TLS backend, the
aac/mp3float/opus/vorbis/flac/alac/pcm decoders, the pcm_f32le
encoder and the aresample/aformat filters. LomaTunes will use it
as-is; an unsuitable build fails the videoclip remux and audio
decoding, and playback reports an error.

FFmpeg is a trademark of Fabrice Bellard, originator of the FFmpeg
project. This notice and LICENSE.txt must stay with the binary.
"@
}

# A staged folder is only reusable when every shipped file still
# matches the pin: the exe's SHA-256 sidecar (written when the
# folder was staged; catches a corrupted cache restore and a
# partial overwrite that left an older exe next to newer files),
# the LGPL license text, and a notice that names this exact
# version/license/source and both FFmpeg jobs. Anything stale
# throws and the caller rebuilds instead of shipping it.
function Test-StagedFFmpegFiles([string]$Dir, $Pin) {
  $exe = Join-Path $Dir 'ffmpeg.exe'
  $sidecar = Join-Path $Dir 'ffmpeg.exe.sha256'
  if (-not (Test-Path -LiteralPath $sidecar)) {
    throw 'staged ffmpeg.exe.sha256 sidecar missing'
  }
  $recorded = (Get-Content -LiteralPath $sidecar -Raw).Trim().ToLowerInvariant()
  if ($recorded -notmatch '^[0-9a-f]{64}$') {
    throw 'staged ffmpeg.exe.sha256 sidecar is not a SHA-256'
  }
  $actual = Get-Sha256 $exe
  if ($actual -ne $recorded) {
    throw "staged ffmpeg.exe hash mismatch (sidecar $recorded, actual $actual)"
  }
  $license = Get-Content -LiteralPath (Join-Path $Dir 'LICENSE.txt') -Raw
  if ($license -notmatch 'GNU LESSER GENERAL PUBLIC LICENSE' -or
      $license -notmatch 'Version 2\.1') {
    throw 'staged LICENSE.txt is not the LGPL-2.1 text'
  }
  $notice = Get-Content -LiteralPath (Join-Path $Dir 'FFMPEG-NOTICE.txt') -Raw
  foreach ($marker in @("FFmpeg $($Pin.version)", $Pin.license,
      $Pin.sourceUrl, $Pin.sha256, 'LomaAudioEngine',
      'LOMATUNES_FFMPEG_PATH')) {
    if (-not $notice.Contains($marker)) {
      throw "staged FFMPEG-NOTICE.txt does not mention '$marker' (stale notice)"
    }
  }
}

# Real remux smoke against the committed synthetic fixtures
# (tools/ffmpeg-test: 1s h264 video-only MP4 + 1s aac audio-only
# M4A; the minimal build has no encoders/lavfi to generate its
# own). Uses the exact copy/faststart shape the app uses, then
# probes by parsing `ffmpeg -i` (no ffprobe in the build) and
# checks the faststart layout (moov before mdat).
function Test-FFmpegSmoke([string]$Exe) {
  $videoOnly = Join-Path $FixtureDir 'video-only.mp4'
  $audioOnly = Join-Path $FixtureDir 'audio-only.m4a'
  foreach ($fixture in @($videoOnly, $audioOnly)) {
    if (-not (Test-Path -LiteralPath $fixture)) {
      throw "FFmpeg smoke fixture missing: $fixture"
    }
  }
  New-Item -ItemType Directory -Force $CacheDir | Out-Null
  $smokeDir = Join-Path $CacheDir ("smoke-$PID")
  if (Test-Path -LiteralPath $smokeDir) {
    Remove-Item -LiteralPath $smokeDir -Recurse -Force
  }
  New-Item -ItemType Directory -Force $smokeDir | Out-Null
  try {
    $merged = Join-Path $smokeDir 'merged.mp4'
    $run = Invoke-FFmpeg $Exe @('-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
      '-i', $videoOnly, '-i', $audioOnly,
      '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
      '-movflags', '+faststart', $merged)
    if ($run.ExitCode -ne 0) {
      throw "FFmpeg remux smoke failed (exit $($run.ExitCode)):`n$($run.Output)"
    }
    if (-not (Test-Path -LiteralPath $merged) -or (Get-Item -LiteralPath $merged).Length -eq 0) {
      throw 'FFmpeg remux smoke produced no merged.mp4.'
    }
    $probe = Invoke-FFmpeg $Exe @('-hide_banner', '-i', $merged)
    if ($probe.Output -notmatch 'Video:\s*h264' -or $probe.Output -notmatch 'Audio:\s*aac') {
      throw "FFmpeg smoke probe did not find h264 video + aac audio in the remux:`n$($probe.Output)"
    }
    $bytes = [IO.File]::ReadAllBytes($merged)
    $text = [Text.Encoding]::ASCII.GetString($bytes)
    $moov = $text.IndexOf('moov'); $mdat = $text.IndexOf('mdat')
    if ($moov -lt 0 -or $mdat -lt 0 -or $moov -gt $mdat) {
      throw "FFmpeg smoke output is not faststart (moov at $moov, mdat at $mdat)."
    }
    Write-Host "[ffmpeg] Remux smoke passed: video-only MP4 + audio-only M4A -> merged MP4 ($($bytes.Length) bytes, h264+aac, stream copy, moov before mdat)."
    # LomaAudioEngine decode smoke: AAC fixture -> f32le PCM on
    # stdout, the exact argv tail the Decoder spawns
    # (-f f32le -ac 2 -ar 48000 -). Writing to a file instead
    # would not exercise the pipe protocol the engine depends on.
    $decode = Invoke-FFmpegStdoutBytes $Exe @('-v', 'error', '-nostdin',
      '-i', $audioOnly, '-vn', '-sn', '-dn', '-map', '0:a:0',
      '-f', 'f32le', '-ac', '2', '-ar', '48000', '-')
    Test-StdoutPcm $decode 'Local decode'
    # HTTPS smoke: same binary, real TLS with certificate
    # verification against a local CA (never -tls_verify 0).
    # Serves the M4A fixture over https://127.0.0.1 and decodes
    # to PCM, proving protocol+TLS+demux+decode end to end.
    $openssl = Join-Path $MsysRoot 'usr\bin\openssl.exe'
    $python = (Get-Command python -ErrorAction SilentlyContinue).Source
    if (-not (Test-Path -LiteralPath $openssl) -or -not $python) {
      throw "HTTPS smoke needs openssl ($openssl) and python on PATH"
    }
    $cert = Join-Path $smokeDir 'cert.pem'
    $key = Join-Path $smokeDir 'key.pem'
    $mk = Invoke-Captured $openssl @('req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', $key, '-out', $cert, '-days', '1', '-nodes',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1') $null
    if ($mk.ExitCode -ne 0) { throw "openssl cert failed:`n$($mk.Output)" }
    $serverPy = Join-Path $smokeDir 'serve.py'
    @"
import http.server, ssl, sys
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(sys.argv[1], sys.argv[2])
handler = lambda *a, **k: http.server.SimpleHTTPRequestHandler(*a, directory=sys.argv[3], **k)
srv = http.server.HTTPServer(('127.0.0.1', 0), handler)
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
print(srv.server_address[1], flush=True)
srv.handle_request()
"@ | Set-Content -LiteralPath $serverPy -Encoding ASCII
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $python
    $psi.Arguments = (@($serverPy, $cert, $key, $FixtureDir) |
      ForEach-Object { Quote-Arg $_ }) -join ' '
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.CreateNoWindow = $true
    $server = [System.Diagnostics.Process]::Start($psi)
    try {
      $port = $server.StandardOutput.ReadLine()
      if (-not $port) { throw 'HTTPS smoke server did not start' }
      # Same stdout PCM shape over verified HTTPS: https input
      # protocol + TLS + demux + decode + pipe output, end to end.
      $https = Invoke-FFmpegStdoutBytes $Exe @('-v', 'error', '-nostdin',
        '-ca_file', $cert,
        '-i', "https://127.0.0.1:$port/audio-only.m4a",
        '-vn', '-sn', '-dn', '-map', '0:a:0',
        '-f', 'f32le', '-ac', '2', '-ar', '48000', '-')
      Test-StdoutPcm $https 'HTTPS decode (TLS verified)'
    } finally {
      if (-not $server.HasExited) { $server.Kill() }
    }
  } finally {
    Remove-Item -LiteralPath $smokeDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if (-not (Test-Path -LiteralPath $PayloadJson)) {
  throw "FFmpeg pin file not found: $PayloadJson"
}
$pin = Get-Content -LiteralPath $PayloadJson -Raw | ConvertFrom-Json
foreach ($field in @('version', 'asset', 'url', 'sha256', 'size', 'license', 'sourceUrl', 'configureFlags')) {
  if (-not $pin.$field) { throw "ffmpeg-payload.json is missing '$field'" }
}
Write-Host "[ffmpeg] Pinned source: FFmpeg $($pin.version), $($pin.license)"
Write-Host "[ffmpeg] Tarball: $($pin.asset) ($($pin.size) bytes, SHA-256 $($pin.sha256))"

$destFull = [IO.Path]::GetFullPath($Destination)
if ((Split-Path $destFull -Leaf) -ne 'ffmpeg') {
  throw "Refusing to stage FFmpeg into '$destFull': destination folder must be named 'ffmpeg'."
}
$stagedExe = Join-Path $destFull 'ffmpeg.exe'

# --- Fast path: staged build restored from CI cache -----------------
if (-not $Force -and (Test-Path -LiteralPath $stagedExe) -and
    (Test-Path -LiteralPath (Join-Path $destFull 'ffmpeg.exe.sha256')) -and
    (Test-Path -LiteralPath (Join-Path $destFull 'LICENSE.txt')) -and
    (Test-Path -LiteralPath (Join-Path $destFull 'FFMPEG-NOTICE.txt'))) {
  try {
    # Hash/license/notice first: a cache restore that mixed files
    # from two builds must rebuild, never ship as-is.
    Test-StagedFFmpegFiles $destFull $pin
    $gate = Test-FFmpegGate $stagedExe $pin
    Write-Host "[ffmpeg] Staged build already present, skipping compile: $($gate.VersionLine)"
    if (-not $SkipSmoke) { Test-FFmpegSmoke $stagedExe }
    $global:LASTEXITCODE = 0
    return
  } catch {
    Write-Host "[ffmpeg] Staged build unusable ($($_.Exception.Message)); rebuilding."
  }
}

# --- Toolchain -------------------------------------------------------
$toolCheck = Invoke-MsysBash 'command -v gcc >/dev/null && command -v make >/dev/null && command -v tar >/dev/null && command -v xz >/dev/null && echo toolchain-ok'
if ($toolCheck.Output -notmatch 'toolchain-ok') {
  Write-Host '[ffmpeg] Installing mingw64 toolchain with pacman (gcc, make, xz)...'
  Invoke-MsysBash 'pacman -Sy --needed --noconfirm mingw-w64-x86_64-gcc make xz diffutils' -Stream | Out-Null
  $toolCheck = Invoke-MsysBash 'command -v gcc >/dev/null && command -v make >/dev/null && echo toolchain-ok; echo PATH=$PATH; ls /mingw64/bin | head -20'
  if ($toolCheck.Output -notmatch 'toolchain-ok') {
    throw "mingw64 toolchain still unavailable after pacman install:`n$($toolCheck.Output)"
  }
}
$gccVersion = (Invoke-MsysBash 'gcc --version | head -1').Output.Trim()
Write-Host "[ffmpeg] Toolchain: $gccVersion"

# --- Download (or reuse the verified cache) -------------------------
New-Item -ItemType Directory -Force $CacheDir | Out-Null
$tarball = Join-Path $CacheDir $pin.asset
$haveVerified = $false
if (Test-Path -LiteralPath $tarball) {
  if ((Get-Item -LiteralPath $tarball).Length -eq $pin.size -and
      (Get-Sha256 $tarball) -eq $pin.sha256.ToLowerInvariant()) {
    Write-Host "[ffmpeg] Reusing cached tarball (SHA-256 verified): $tarball"
    $haveVerified = $true
  } else {
    Write-Host '[ffmpeg] Cached tarball does not match the pin; downloading again.'
    Remove-Item -LiteralPath $tarball -Force
  }
}
if (-not $haveVerified) {
  Write-Host "[ffmpeg] Downloading $($pin.url)"
  try {
    Invoke-WebRequest -Uri $pin.url -OutFile $tarball -UseBasicParsing
  } catch {
    throw ("FFmpeg source download failed: $($_.Exception.Message)`n" +
      'Do not silently switch versions: update installer/ffmpeg-payload.json ' +
      '(version, asset, URL, size, SHA-256) and docs/ffmpeg-license.md ' +
      "together. See docs/ffmpeg-license.md, 'Updating the pin'.")
  }
  $actualSize = (Get-Item -LiteralPath $tarball).Length
  $actualHash = Get-Sha256 $tarball
  if ($actualSize -ne $pin.size -or $actualHash -ne $pin.sha256.ToLowerInvariant()) {
    Remove-Item -LiteralPath $tarball -Force -ErrorAction SilentlyContinue
    throw "FFmpeg tarball does not match the pin (size $actualSize vs $($pin.size), SHA-256 $actualHash vs $($pin.sha256)); refusing to build."
  }
  Write-Host '[ffmpeg] Downloaded tarball verified against the pin.'
}

# --- Extract, configure, build --------------------------------------
$srcParent = Join-Path $CacheDir ("src-" + $pin.version)
if (Test-Path -LiteralPath $srcParent) {
  Remove-Item -LiteralPath $srcParent -Recurse -Force
}
New-Item -ItemType Directory -Force $srcParent | Out-Null
$extract = Invoke-MsysBash ("tar -xJf '{0}' -C '{1}'" -f (ConvertTo-MsysPath $tarball), (ConvertTo-MsysPath $srcParent))
if ($extract.ExitCode -ne 0) { throw "Tarball extraction failed:`n$($extract.Output)" }
$srcDir = Join-Path $srcParent ("ffmpeg-" + $pin.version)
if (-not (Test-Path -LiteralPath (Join-Path $srcDir 'configure'))) {
  throw "Extracted source not found at $srcDir"
}
$licenseSrc = Join-Path $srcDir 'COPYING.LGPLv2.1'
if (-not (Test-Path -LiteralPath $licenseSrc)) {
  throw 'COPYING.LGPLv2.1 missing from the source tarball; refusing to ship without the license.'
}

$allFlags = @($pin.configureFlags) + $script:WindowsConfigureFlags
Write-Host "[ffmpeg] Configure: $($allFlags -join ' ')"
$buildScript = "set -e; cd '{0}'; ./configure {1}; make -j`"`$(nproc)`"; strip ffmpeg.exe; ls -l ffmpeg.exe" -f `
  (ConvertTo-MsysPath $srcDir), ($allFlags -join ' ')
Invoke-MsysBash $buildScript -Stream | Out-Null
$builtExe = Join-Path $srcDir 'ffmpeg.exe'
if (-not (Test-Path -LiteralPath $builtExe)) {
  throw 'Build finished without producing ffmpeg.exe.'
}

# --- Verify BEFORE overwriting the staged folder ---------------------
# Gate, static-import proof and smokes run against the built exe
# in the build tree. Only a build that passes all of them may
# replace the staged folder; the old order deleted the staged
# folder first, so a failing gate/smoke destroyed the previous
# good build and left a broken one in its place.
$gate = Test-FFmpegGate $builtExe $pin
Write-Host "[ffmpeg] $($gate.VersionLine)"
Write-Host '[ffmpeg] License gate passed: no --enable-gpl / --enable-nonfree.'

# Static-link proof: only Windows system DLLs may be imported.
$objdump = Invoke-MsysBash ("objdump -p '{0}' | grep 'DLL Name:' || true" -f (ConvertTo-MsysPath $builtExe))
$imports = @($objdump.Output -split "`r?`n" |
  ForEach-Object { if ($_ -match 'DLL Name:\s*(\S+)') { $Matches[1] } } |
  Where-Object { $_ })
if ($imports.Count -gt 0) {
  Write-Host "[ffmpeg] Imports: $($imports -join ', ')"
  $bad = @($imports | Where-Object { $_ -match 'libwinpthread|libgcc|libstdc\+\+|libssp|^msys-.*\.dll$' })
  if ($bad.Count -gt 0) {
    throw "ffmpeg.exe is not fully static; non-system imports: $($bad -join ', ')"
  }
  Write-Host '[ffmpeg] Static check passed: only Windows system DLLs imported.'
} else {
  # Required, not a warning: without objdump there is no proof
  # the binary is static, and a non-static ffmpeg.exe fails on
  # user machines missing the mingw runtime DLLs.
  throw '[ffmpeg] objdump unavailable or produced no imports; static-import check cannot run, refusing to stage an unaudited binary.'
}

if (-not $SkipSmoke) { Test-FFmpegSmoke $builtExe }
else { Write-Host '[ffmpeg] Smokes skipped (-SkipSmoke).' }

# --- Stage into a sibling folder, verify, then swap ------------------
$builtHash = Get-Sha256 $builtExe
$stageDir = "$destFull.staging-$PID"
$backupDir = "$destFull.previous-$PID"
foreach ($dir in @($stageDir, $backupDir)) {
  if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
}
New-Item -ItemType Directory -Force $stageDir | Out-Null
try {
  Copy-Item -LiteralPath $builtExe -Destination (Join-Path $stageDir 'ffmpeg.exe')
  Copy-Item -LiteralPath $licenseSrc -Destination (Join-Path $stageDir 'LICENSE.txt')
  Set-Content -LiteralPath (Join-Path $stageDir 'FFMPEG-NOTICE.txt') `
    -Value (Get-FFmpegNotice $pin $allFlags $gate) -Encoding utf8
  Set-Content -LiteralPath (Join-Path $stageDir 'ffmpeg.exe.sha256') `
    -Value $builtHash -Encoding ascii -NoNewline
  # The exact bytes about to ship: hash, license and notice must
  # verify in the staging folder before anything is overwritten.
  Test-StagedFFmpegFiles $stageDir $pin
  if ((Get-Sha256 (Join-Path $stageDir 'ffmpeg.exe')) -ne $builtHash) {
    throw 'Staged ffmpeg.exe hash differs from the verified build; not overwriting.'
  }
  # Swap with rollback: the previous staged folder survives until
  # the swapped copy re-verifies in place.
  if (Test-Path -LiteralPath $destFull) {
    Move-Item -LiteralPath $destFull -Destination $backupDir
  }
  try {
    Move-Item -LiteralPath $stageDir -Destination $destFull
    Test-StagedFFmpegFiles $destFull $pin
    $null = Test-FFmpegGate $stagedExe $pin
  } catch {
    if (Test-Path -LiteralPath $destFull) {
      Remove-Item -LiteralPath $destFull -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $backupDir) {
      Move-Item -LiteralPath $backupDir -Destination $destFull
    }
    throw "Staged FFmpeg failed verification after swap and was rolled back: $($_.Exception.Message)"
  }
  if (Test-Path -LiteralPath $backupDir) {
    Remove-Item -LiteralPath $backupDir -Recurse -Force
  }
} finally {
  if (Test-Path -LiteralPath $stageDir) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$staged = @(Get-ChildItem -LiteralPath $destFull -File | Sort-Object Name)
$dlls = @($staged | Where-Object { $_.Extension -eq '.dll' })
if ($dlls.Count -gt 0) { throw "Minimal FFmpeg must ship no DLLs, found: $($dlls.Name -join ', ')" }
$total = ($staged | Measure-Object Length -Sum).Sum
foreach ($file in $staged) {
  Write-Host ("[ffmpeg]   {0,-24} {1,12} bytes" -f $file.Name, $file.Length)
}
Write-Host "[ffmpeg] Staged $($staged.Count) files, $total bytes total, into $destFull"
if ($env:GITHUB_STEP_SUMMARY) {
  "FFmpeg $($pin.version) minimal static ($($pin.license), built from source): $($staged.Count) files, $total bytes staged into dist/LomaTunes/ffmpeg" >> $env:GITHUB_STEP_SUMMARY
}
# ffmpeg runs via Process.Start above, which never sets the
# caller's $LASTEXITCODE; pin it so CI's `if ($LASTEXITCODE -ne 0)`
# gate reads success deterministically (failures throw instead).
$global:LASTEXITCODE = 0
