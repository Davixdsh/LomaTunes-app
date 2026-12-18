; LomaTunes for Windows - traditional per-user installer (Inno Setup 6).
;
; The app is an unpackaged Win32 executable (no MSIX, no package identity,
; no certificate to install by hand). This setup copies the distribution
; folder prepared by scripts\prepare-distribution.ps1 into
; %LOCALAPPDATA%\Programs\LomaTunes and silently installs the official
; Microsoft prerequisite when it is missing:
;   - Windows App SDK Runtime 1.8 x64 (framework-dependent deployment,
;     installed for the current user only, without elevation)
; The Visual C++ runtime DLLs ship app-locally beside LomaTunes.exe, so
; no system-wide VC++ Redistributable install (and no UAC prompt) is needed.
;
; Online build (/DOnlineInstaller, the default in CI): the small setup
; downloads at install time only what is missing -- the Microsoft
; prerequisites from the official aka.ms links (Authenticode signature
; verified before running) and the embedded-Python payload zip from
; the public Davixdsh/LomaTunes-Python-dependances repository (SHA-256
; pinned at build time from installer\python-payload.json and verified
; before extraction). Already-installed prerequisites are detected
; and skipped. Microsoft binaries are never redistributed from our
; own repository; only Python/Python libraries live there.
;
; Offline build (no /DOnlineInstaller): the Windows App SDK runtime
; installer embedded by scripts\download-prereqs.ps1 and Python inside
; the distribution. Nothing in this setup requests elevation: the app
; installs per-user and the runtime installer registers its MSIX
; packages for the current user when run unelevated.
;
; Build online:  ISCC.exe /DAppVersion=0.3.1 /DOnlineInstaller
;   /DPythonPayloadUrl=<url> /DPythonPayloadSha256=<sha256> installer\LomaTunes.iss
; Build offline: ISCC.exe /DAppVersion=0.3.1 installer\LomaTunes.iss
; Output: installer\Output\LomaTunes-Setup-<version>.exe
; The installer is unsigned (no commercial code-signing certificate).

#ifndef AppVersion
  #define AppVersion "0.3.1"
#endif
#define DistDir "..\dist\LomaTunes"
#ifdef OnlineInstaller
  #ifndef PythonPayloadUrl
    #error Online installer requires /DPythonPayloadUrl (see installer/python-payload.json)
  #endif
  #ifndef PythonPayloadSha256
    #error Online installer requires /DPythonPayloadSha256 (see installer/python-payload.json)
  #endif
#endif

[Setup]
AppId={{8E6DA7C8-BCAF-483E-950A-65857E33A297}
AppName=LomaTunes
AppVersion={#AppVersion}
AppPublisher=ThisIsLoma
AppPublisherURL=https://github.com/Davixdsh/LomaTunes-app
AppSupportURL=https://github.com/Davixdsh/LomaTunes-app/issues
VersionInfoCompany=ThisIsLoma
VersionInfoProductName=LomaTunes
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\LomaTunes
DisableProgramGroupPage=yes
DisableWelcomePage=no
DisableDirPage=no
ShowLanguageDialog=auto
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=Output
OutputBaseFilename=LomaTunes-Setup-{#AppVersion}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=LomaTunes
UninstallDisplayIcon={app}\LomaTunes.ico
SetupIconFile=..\windows\LomaTunesWindows\LomaTunesWindows.ico
CloseApplications=yes
RestartApplications=no

; Same nine languages as the LomaTube installer, English fallback.
[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"
Name: "spanish"; MessagesFile: "compiler:Languages\Spanish.isl"
Name: "french"; MessagesFile: "compiler:Languages\French.isl"
Name: "german"; MessagesFile: "compiler:Languages\German.isl"
Name: "italian"; MessagesFile: "compiler:Languages\Italian.isl"
Name: "japanese"; MessagesFile: "compiler:Languages\Japanese.isl"
Name: "korean"; MessagesFile: "compiler:Languages\Korean.isl"
Name: "chinesesimplified"; MessagesFile: "languages\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
; Whole distribution folder (exe, Bundle, python, python-app, DLLs).
Source: "{#DistDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion
#ifndef OnlineInstaller
; Embedded official prerequisites (offline build only): extracted to
; {tmp} on demand by the code below, never into the app folder. The
; online build downloads them from aka.ms instead (see [Code]).
Source: "prereqs\windowsappruntimeinstall-x64.exe"; Flags: dontcopy
#endif

[Icons]
; IconFilename points at the shipped .ico, not the exe: Explorer left the
; desktop shortcut blank when it had to extract the icon embedded in
; LomaTunes.exe, while the runtime window/taskbar icon showed fine.
Name: "{userprograms}\LomaTunes"; Filename: "{app}\LomaTunes.exe"; WorkingDir: "{app}"; IconFilename: "{app}\LomaTunes.ico"; AppUserModelID: "ThisIsLoma.LomaTunes"
Name: "{userdesktop}\LomaTunes"; Filename: "{app}\LomaTunes.exe"; WorkingDir: "{app}"; IconFilename: "{app}\LomaTunes.ico"; AppUserModelID: "ThisIsLoma.LomaTunes"; Tasks: desktopicon

[Run]
Filename: "{app}\LomaTunes.exe"; Description: "{cm:LaunchProgram,LomaTunes}"; Flags: nowait postinstall skipifsilent

[Code]
{ --- Windows App SDK Runtime 1.8 detection -------------------------------
  The framework package lands in
  %ProgramFiles%\WindowsApps\Microsoft.WindowsAppRuntime.1.8_<ver>_x64__8wekyb3d8bbwe
  Any 1.8 x64 servicing version satisfies the Bootstrapper request
  (major/minor 1.8, minimum runtime version from the SDK headers), and
  the official installer itself never downgrades, so presence is enough. }
function WinAppRuntime18Installed: Boolean;
var
  FindRec: TFindRec;
  Base: String;
begin
  Result := False;
  Base := ExpandConstant('{commonpf}\WindowsApps\');
  if FindFirst(Base + 'Microsoft.WindowsAppRuntime.1.8_*_x64__8wekyb3d8bbwe', FindRec) then
  begin
    Result := True;
    FindClose(FindRec);
  end;
end;


{ Accurate per-user detection: the WindowsApps folder is not reliably
  enumerable by a non-admin process, which made the folder check fail
  on machines where the runtime was already installed and re-ran the
  prerequisite (with elevation) on every install. Get-AppxPackage
  queries the current user's package registrations directly. }
function WinAppRuntime18RegisteredForUser: Boolean;
var
  ResultCode: Integer;
  PowerShellExe: String;
begin
  PowerShellExe := ExpandConstant('{win}\Sysnative\WindowsPowerShell\v1.0\powershell.exe');
  if not FileExists(PowerShellExe) then
    PowerShellExe := 'powershell.exe';
  Result := Exec(PowerShellExe,
    '-NoProfile -NonInteractive -Command "if (Get-AppxPackage -Name ''Microsoft.WindowsAppRuntime.1.8'' | Where-Object { $_.Architecture -eq ''X64'' }) { exit 0 } else { exit 1 }"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
  Log('Windows App SDK 1.8 registered for current user: ' + IntToStr(Ord(Result)));
end;

function WinAppRuntime18Ready: Boolean;
begin
  Result := WinAppRuntime18Installed or WinAppRuntime18RegisteredForUser;
end;

{ Run the Windows App SDK runtime installer unelevated: Microsoft's
  installer registers the MSIX packages for the current user only
  when it is not elevated (system-wide provisioning is what required
  administrator rights and produced the UAC password prompt on every
  install). Returns '' on success or a user-facing error message. }
function InstallPrerequisite(const FileName, Params, DisplayName: String): String;
var
  ResultCode: Integer;
  Path: String;
begin
  Result := '';
#ifdef OnlineInstaller
  { Downloaded and signature-verified by DownloadMicrosoftPrerequisite. }
  Path := ExpandConstant('{tmp}\') + FileName;
#else
  ExtractTemporaryFile(FileName);
  Path := ExpandConstant('{tmp}\') + FileName;
#endif
  Log('Installing prerequisite: ' + DisplayName);
  if not ShellExec('open', Path, Params, '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Result := 'Nao foi possivel iniciar a instalacao de ' + DisplayName + '.'
  else if (ResultCode <> 0) and (ResultCode <> 1638) and (ResultCode <> 3010) then
    { 1638 = newer version already present, 3010 = success, reboot advised }
    Result := 'A instalacao de ' + DisplayName + ' falhou (codigo ' +
      IntToStr(ResultCode) + '). O LomaTunes nao foi instalado.';
end;


#ifdef OnlineInstaller
{ Run a PowerShell script hidden and wait; True on exit code 0.
  The script is written to a .ps1 file in the temp folder and run with -File:
  passing code through -Command quoting proved unreliable (the
  signature check failed without ever reporting what it saw).
  The script logs to lomatunes-setup-step.log in temp, which is copied
  into the setup log so failures are diagnosable. }
function RunPowerShell(const Script: String): Boolean;
var
  ResultCode: Integer;
  ScriptPath, LogPath, PowerShellExe: String;
  LogText: AnsiString;
begin
  ScriptPath := ExpandConstant('{tmp}\lomatunes-setup-step.ps1');
  LogPath := ExpandConstant('{tmp}\lomatunes-setup-step.log');
  DeleteFile(LogPath);
  SaveStringToFile(ScriptPath,
    '$ErrorActionPreference = ''Stop''' + #13#10 +
    '$ProgressPreference = ''SilentlyContinue''' + #13#10 +
    { A PSModulePath inherited from another PowerShell edition breaks
      5.1 module loading (Microsoft.PowerShell.Security); reset it. }
    '$env:PSModulePath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules"' + #13#10 +
    'try {' + #13#10 + Script + #13#10 +
    '} catch {' + #13#10 +
    '  $_ | Out-String | Add-Content -LiteralPath ''' + LogPath + '''' + #13#10 +
    '  exit 1' + #13#10 + '}' + #13#10, False);
  { Setup is a 32-bit process: plain powershell.exe resolves to the
    32-bit host, whose Microsoft.PowerShell.Security module failed to
    load (Get-AuthenticodeSignature unavailable). Prefer the 64-bit
    host via Sysnative when present. }
  PowerShellExe := ExpandConstant('{win}\Sysnative\WindowsPowerShell\v1.0\powershell.exe');
  if not FileExists(PowerShellExe) then
    PowerShellExe := 'powershell.exe';
  Result := Exec(PowerShellExe,
    '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ScriptPath + '"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
  if LoadStringFromFile(LogPath, LogText) then
    Log('PowerShell step: ' + LogText);
end;


{ --- Download progress ---------------------------------------------------
  Native Inno downloads report bytes through OnDownloadProgress; the
  callback paints percentage, downloaded/total MB and current speed on
  the preparing page instead of a static "installing" label. }
var
  DownloadDisplayName: String;
  DownloadStartTick: Cardinal;
  DownloadLastTick: Cardinal;
  DownloadLastBytes: Int64;
  DownloadSpeedMBs: Double;

function GetTickCount: Cardinal;
  external 'GetTickCount@kernel32.dll stdcall';

function FormatMB(const Bytes: Int64): String;
begin
  Result := Format('%.1f', [Bytes / 1048576.0]);
end;

function OnDownloadProgress(const Url, FileName: String;
  const Progress, ProgressMax: Int64): Boolean;
var
  NowTick: Cardinal;
  Percent: Integer;
  Caption: String;
begin
  Result := True;
  NowTick := GetTickCount;
  if (NowTick - DownloadLastTick >= 500) and (Progress > DownloadLastBytes) then
  begin
    DownloadSpeedMBs := ((Progress - DownloadLastBytes) / 1048576.0) /
      ((NowTick - DownloadLastTick) / 1000.0);
    DownloadLastTick := NowTick;
    DownloadLastBytes := Progress;
  end;
  if ProgressMax > 0 then
    Percent := Integer((Progress * 100) div ProgressMax)
  else
    Percent := 0;
  Caption := 'Baixando ' + DownloadDisplayName + ': ' + IntToStr(Percent) +
    '% (' + FormatMB(Progress) + ' MB';
  if ProgressMax > 0 then
    Caption := Caption + ' de ' + FormatMB(ProgressMax) + ' MB';
  Caption := Caption + ')';
  if DownloadSpeedMBs > 0 then
    Caption := Caption + ' - ' + Format('%.1f', [DownloadSpeedMBs]) + ' MB/s';
  WizardForm.StatusLabel.Caption := Caption;
  if ProgressMax > 0 then
  begin
    WizardForm.ProgressGauge.Min := 0;
    WizardForm.ProgressGauge.Max := 1000;
    WizardForm.ProgressGauge.Position := Integer((Progress * 1000) div ProgressMax);
  end;
  WizardForm.Refresh;
end;

{ Download one file into the temp folder with visible progress. RequiredSha256
  may be empty (Microsoft prerequisites are Authenticode-verified
  after download instead). Returns empty on success. }
function DownloadWithProgress(const Url, FileName, DisplayName,
  RequiredSha256: String): String;
begin
  Result := '';
  DownloadDisplayName := DisplayName;
  DownloadStartTick := GetTickCount;
  DownloadLastTick := DownloadStartTick;
  DownloadLastBytes := 0;
  DownloadSpeedMBs := 0;
  WizardForm.StatusLabel.Caption := 'Baixando ' + DisplayName + '...';
  WizardForm.ProgressGauge.Position := 0;
  WizardForm.Refresh;
  Log('Downloading ' + DisplayName + ' from ' + Url);
  try
    DownloadTemporaryFile(Url, FileName, RequiredSha256, @OnDownloadProgress);
  except
    Result := 'Nao foi possivel baixar ' + DisplayName +
      '. Verifique a conexao com a internet e tente novamente. (' +
      GetExceptionMessage + ')';
    Log('Download failed for ' + DisplayName + ': ' + GetExceptionMessage);
  end;
  if Result = '' then
    WizardForm.StatusLabel.Caption := 'Download concluido: ' + DisplayName;
end;

{ Download one official Microsoft prerequisite from its aka.ms link
  and verify its Authenticode signature is valid and issued to
  Microsoft Corporation before it is ever executed. }
function DownloadMicrosoftPrerequisite(const Url, FileName, DisplayName: String): String;
var
  Dest: String;
begin
  Dest := ExpandConstant('{tmp}\') + FileName;
  Result := DownloadWithProgress(Url, FileName, DisplayName, '');
  if Result <> '' then
    Exit;
  WizardForm.StatusLabel.Caption := 'Verificando assinatura de ' + DisplayName + '...';
  WizardForm.Refresh;
  if not RunPowerShell(
      'Import-Module Microsoft.PowerShell.Security' + #13#10 +
      '$s = Get-AuthenticodeSignature -LiteralPath ''' + Dest + '''' + #13#10 +
      '"status=$($s.Status) subject=$($s.SignerCertificate.Subject) size=$((Get-Item -LiteralPath ''' + Dest + ''').Length)" | ' +
      'Add-Content -LiteralPath ''' + ExpandConstant('{tmp}\lomatunes-setup-step.log') + '''' + #13#10 +
      'if ($s.Status -ne ''Valid'' -or $s.SignerCertificate.Subject -notmatch ''Microsoft Corporation'') {' + #13#10 +
      '  throw "Authenticode verification failed: $($s.Status) $($s.SignerCertificate.Subject)"' + #13#10 +
      '}') then
    Result := 'Nao foi possivel confirmar a assinatura de ' + DisplayName +
      ' do site oficial da Microsoft. O LomaTunes nao foi instalado.';
end;

{ Download the embedded-Python payload (CPython + Python libraries;
  python-app, our own code, ships inside the setup) from the public
  LomaTunes-Python-dependances repository, verify the SHA-256 pinned
  at build time, and extract it into the app folder. The loader DLLs
  the exe links against are copied beside LomaTunes.exe, exactly
  where the offline distribution puts them. }
function InstallPythonPayload: String;
var
  ZipPath, AppDir, MarkerPath, MarkerText: String;
  Marker: AnsiString;
begin
  Result := '';
  ZipPath := ExpandConstant('{tmp}\lomatunes-python-payload.zip');
  AppDir := ExpandConstant('{app}');
  if not ForceDirectories(AppDir) then
  begin
    Result := 'Nao foi possivel criar a pasta de instalacao.';
    Exit;
  end;
  { Delta update: an existing install whose Python payload marker
    matches the pinned SHA-256 (and whose runtime files are present)
    keeps its python tree -- updating the app no longer downloads the
    ~21 MB payload again when it did not change. The marker is
    written after every verified extraction below and by the delta
    updater (installer\LomaTunes-Update.ps1). }
  MarkerPath := AppDir + '\python\.payload-sha256';
  if LoadStringFromFile(MarkerPath, Marker) then
  begin
    MarkerText := Trim(String(Marker));
    if (Lowercase(MarkerText) = Lowercase('{#PythonPayloadSha256}')) and
       FileExists(AppDir + '\python\python312.dll') then
    begin
      Log('Python payload already current (marker matches pinned SHA-256); skipping download.');
      { Standard library only: drop legacy third-party packages. }
      DelTree(AppDir + '\python\Lib\site-packages\yt_dlp', True, True, True);
      DelTree(AppDir + '\python\Lib\site-packages\ytmusicapi', True, True, True);
      DelTree(AppDir + '\python\Lib\site-packages\pykakasi', True, True, True);
      DelTree(AppDir + '\python\Lib\site-packages\pypinyin', True, True, True);
      DelTree(AppDir + '\python\Lib\site-packages\hangul_romanize', True, True, True);
      DelTree(AppDir + '\python\Lib\site-packages\jaconv', True, True, True);
      DelTree(AppDir + '\python\Lib\site-packages\unidecode', True, True, True);
      WizardForm.StatusLabel.Caption := 'Componentes do Python ja atualizados.';
      FileCopy(AppDir + '\python\python312.dll', AppDir + '\python312.dll', False);
      FileCopy(AppDir + '\python\vcruntime140.dll', AppDir + '\vcruntime140.dll', False);
      FileCopy(AppDir + '\python\vcruntime140_1.dll', AppDir + '\vcruntime140_1.dll', False);
      FileCopy(AppDir + '\python\msvcp140.dll', AppDir + '\msvcp140.dll', False);
      Exit;
    end;
  end;
  Log('Downloading Python payload: {#PythonPayloadUrl}');
  { Update path: remove the previous Python tree first so stale
    site-packages from an older payload never survive. }
  DelTree(AppDir + '\python', True, True, True);
  { DownloadTemporaryFile verifies the pinned SHA-256 itself and
    reports byte progress; PowerShell only extracts afterwards. }
  Result := DownloadWithProgress('{#PythonPayloadUrl}',
    'lomatunes-python-payload.zip', 'componentes do Python',
    '{#PythonPayloadSha256}');
  if Result <> '' then
    Exit;
  WizardForm.StatusLabel.Caption := 'Extraindo componentes do Python...';
  WizardForm.Refresh;
  if not RunPowerShell(
      '$hash = (Get-FileHash -LiteralPath ''' + ZipPath + ''' -Algorithm SHA256).Hash' + #13#10 +
      '"python payload sha256=$hash size=$((Get-Item -LiteralPath ''' + ZipPath + ''').Length)" | ' +
      'Add-Content -LiteralPath ''' + ExpandConstant('{tmp}\lomatunes-setup-step.log') + '''' + #13#10 +
      'if ($hash -ne ''{#PythonPayloadSha256}'') { throw "Python payload SHA-256 mismatch: $hash" }' + #13#10 +
      'Expand-Archive -LiteralPath ''' + ZipPath + ''' -DestinationPath ''' + AppDir + ''' -Force') then
  begin
    Result := 'Nao foi possivel baixar, verificar ou extrair os componentes do Python. ' +
      'Verifique a conexao com a internet e tente novamente.';
    Exit;
  end;
  if not FileExists(AppDir + '\python\python312.dll') then
  begin
    Result := 'Os componentes do Python baixados estao incompletos. O LomaTunes nao foi instalado.';
    Exit;
  end;
  { Standard library only: drop legacy third-party packages from the
    immutable payload before the app ever runs. }
  DelTree(AppDir + '\python\Lib\site-packages\yt_dlp', True, True, True);
  DelTree(AppDir + '\python\Lib\site-packages\ytmusicapi', True, True, True);
  DelTree(AppDir + '\python\Lib\site-packages\pykakasi', True, True, True);
  DelTree(AppDir + '\python\Lib\site-packages\pypinyin', True, True, True);
  DelTree(AppDir + '\python\Lib\site-packages\hangul_romanize', True, True, True);
  DelTree(AppDir + '\python\Lib\site-packages\jaconv', True, True, True);
  DelTree(AppDir + '\python\Lib\site-packages\unidecode', True, True, True);
  FileCopy(AppDir + '\python\python312.dll', AppDir + '\python312.dll', False);
  FileCopy(AppDir + '\python\vcruntime140.dll', AppDir + '\vcruntime140.dll', False);
  FileCopy(AppDir + '\python\vcruntime140_1.dll', AppDir + '\vcruntime140_1.dll', False);
  FileCopy(AppDir + '\python\msvcp140.dll', AppDir + '\msvcp140.dll', False);
  { Record which payload is installed so the next update (full setup
    or delta updater) can skip downloading it again. }
  SaveStringToFile(MarkerPath, Lowercase('{#PythonPayloadSha256}'), False);
end;
#endif

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
#ifdef OnlineInstaller
  if not WinAppRuntime18Ready then
  begin
    Result := DownloadMicrosoftPrerequisite(
      'https://aka.ms/windowsappsdk/1.8/latest/windowsappruntimeinstall-x64.exe',
      'windowsappruntimeinstall-x64.exe', 'Windows App SDK Runtime 1.8');
    if Result = '' then
    begin
      WizardForm.StatusLabel.Caption :=
        'Instalando Windows App SDK Runtime 1.8 para o seu usuario...';
      WizardForm.Refresh;
      Result := InstallPrerequisite('windowsappruntimeinstall-x64.exe', '--quiet',
        'Windows App SDK Runtime 1.8');
    end;
  end;
  if Result = '' then
    Result := InstallPythonPayload;
#else
  if not WinAppRuntime18Ready then
    Result := InstallPrerequisite('windowsappruntimeinstall-x64.exe', '--quiet',
      'Windows App SDK Runtime 1.8');
#endif
end;

{ Every install/update clears only disposable physical cache folders.
  User data in %LOCALAPPDATA%\LomaTunes -- the AsyncStorage database
  (playlists, favorites, history, account, settings, downloads and
  user-approved lyrics), logs and downloads -- is preserved. Cache
  records inside AsyncStorage are cleared by the app on its first launch
  of the new version (allowlist in updateCacheClear.cjs), because the
  installer must never delete the shared database itself. }
procedure CurStepChanged(CurStep: TSetupStep);
var
  DataDir: String;
begin
  if CurStep = ssPostInstall then
  begin
    DataDir := ExpandConstant('{localappdata}\LomaTunes');
    DelTree(DataDir + '\audio_cache', True, True, True);
    DelTree(DataDir + '\video_cache', True, True, True);
    DelTree(DataDir + '\cache', True, True, True);
    DelTree(ExpandConstant('{app}\python-app\ytdlp\__pycache__'),
      True, True, True);
    ForceDirectories(DataDir);
    SaveStringToFile(DataDir + '\installed-version.txt',
      '{#AppVersion}', False);
    Log('Cleared disposable cache folders for version {#AppVersion}; user data preserved.');
  end;
end;

{ User data lives in %LOCALAPPDATA%\LomaTunes (AsyncStorage database,
  caches, downloads) and survives update/reinstall. Uninstall keeps it
  by default; only an explicit Yes here removes it. }
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if (CurUninstallStep = usPostUninstall) and not UninstallSilent then
  begin
    DataDir := ExpandConstant('{localappdata}\LomaTunes');
    if DirExists(DataDir) and
       (MsgBox('Remover tambem os dados do usuario (configuracoes, cache e downloads)?',
          mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES) then
      DelTree(DataDir, True, True, True);
  end;
end;
