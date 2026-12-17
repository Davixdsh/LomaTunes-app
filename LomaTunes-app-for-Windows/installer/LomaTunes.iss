; LomaTunes for Windows - traditional per-user installer (Inno Setup 6).
;
; The app is an unpackaged Win32 executable (no MSIX, no package identity,
; no certificate to install by hand). This setup copies the distribution
; folder prepared by scripts\prepare-distribution.ps1 into
; %LOCALAPPDATA%\Programs\LomaTunes and silently installs the official
; Microsoft prerequisites when they are missing:
;   - Windows App SDK Runtime 1.8 x64 (framework-dependent deployment)
;   - Visual C++ Redistributable x64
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
; Offline build (no /DOnlineInstaller): prerequisites embedded by
; scripts\download-prereqs.ps1 and Python inside the distribution,
; exactly as before. Elevation is requested only for a prerequisite
; that actually needs installing; the app installs per-user.
;
; Build online:  ISCC.exe /DAppVersion=0.1.12 /DOnlineInstaller
;   /DPythonPayloadUrl=<url> /DPythonPayloadSha256=<sha256> installer\LomaTunes.iss
; Build offline: ISCC.exe /DAppVersion=0.1.12 installer\LomaTunes.iss
; Output: installer\Output\LomaTunes-Setup.exe
; The installer is unsigned (no commercial code-signing certificate).

#ifndef AppVersion
  #define AppVersion "0.1.12"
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
OutputBaseFilename=LomaTunes-Setup
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=LomaTunes
UninstallDisplayIcon={app}\LomaTunes.exe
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
Source: "prereqs\vc_redist.x64.exe"; Flags: dontcopy
#endif

[Icons]
Name: "{userprograms}\LomaTunes"; Filename: "{app}\LomaTunes.exe"; WorkingDir: "{app}"
Name: "{userdesktop}\LomaTunes"; Filename: "{app}\LomaTunes.exe"; WorkingDir: "{app}"; Tasks: desktopicon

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

{ --- Visual C++ Redistributable detection --------------------------------
  Canonical registry location documented by Microsoft. Require at least
  14.50 (the v145 toolset this app is built with); a newer installed
  runtime is kept as-is, never downgraded. }
function VCRedistInstalled: Boolean;
var
  Major, Minor, Bld, Installed: Cardinal;
  Key: String;
begin
  Result := False;
  Key := 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64';
  if RegQueryDWordValue(HKLM, Key, 'Installed', Installed) and (Installed = 1) and
     RegQueryDWordValue(HKLM, Key, 'Major', Major) and
     RegQueryDWordValue(HKLM, Key, 'Minor', Minor) and
     RegQueryDWordValue(HKLM, Key, 'Bld', Bld) then
    Result := (Major > 14) or ((Major = 14) and (Minor >= 50));
end;

{ Run one embedded prerequisite elevated (only this step elevates; the
  app install stays in the original user's profile). Returns '' on
  success or a user-facing error message. }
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
  if not ShellExec('runas', Path, Params, '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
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

{ Download one official Microsoft prerequisite from its aka.ms link
  and verify its Authenticode signature is valid and issued to
  Microsoft Corporation before it is ever executed. }
function DownloadMicrosoftPrerequisite(const Url, FileName, DisplayName: String): String;
var
  Dest: String;
begin
  Result := '';
  Dest := ExpandConstant('{tmp}\') + FileName;
  Log('Downloading prerequisite from official Microsoft link: ' + DisplayName);
  if not RunPowerShell(
      '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12' + #13#10 +
      'Invoke-WebRequest -Uri ''' + Url + ''' -OutFile ''' + Dest + ''' -UseBasicParsing' + #13#10 +
      'Import-Module Microsoft.PowerShell.Security' + #13#10 +
      '$s = Get-AuthenticodeSignature -LiteralPath ''' + Dest + '''' + #13#10 +
      '"status=$($s.Status) subject=$($s.SignerCertificate.Subject) size=$((Get-Item -LiteralPath ''' + Dest + ''').Length)" | ' +
      'Add-Content -LiteralPath ''' + ExpandConstant('{tmp}\lomatunes-setup-step.log') + '''' + #13#10 +
      'if ($s.Status -ne ''Valid'' -or $s.SignerCertificate.Subject -notmatch ''Microsoft Corporation'') {' + #13#10 +
      '  throw "Authenticode verification failed: $($s.Status) $($s.SignerCertificate.Subject)"' + #13#10 +
      '}') then
    Result := 'Nao foi possivel baixar ou confirmar a assinatura de ' + DisplayName +
      ' do site oficial da Microsoft. Verifique a conexao com a internet e tente novamente.';
end;

{ Download the embedded-Python payload (CPython + Python libraries;
  python-app, our own code, ships inside the setup) from the public
  LomaTunes-Python-dependances repository, verify the SHA-256 pinned
  at build time, and extract it into the app folder. The loader DLLs
  the exe links against are copied beside LomaTunes.exe, exactly
  where the offline distribution puts them. }
function InstallPythonPayload: String;
var
  ZipPath, AppDir: String;
begin
  Result := '';
  ZipPath := ExpandConstant('{tmp}\lomatunes-python-payload.zip');
  AppDir := ExpandConstant('{app}');
  Log('Downloading Python payload: {#PythonPayloadUrl}');
  if not ForceDirectories(AppDir) then
  begin
    Result := 'Nao foi possivel criar a pasta de instalacao.';
    Exit;
  end;
  { Update path: remove the previous Python tree first so stale
    site-packages from an older payload never survive. }
  DelTree(AppDir + '\python', True, True, True);
  if not RunPowerShell(
      '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12' + #13#10 +
      'Invoke-WebRequest -Uri ''{#PythonPayloadUrl}'' -OutFile ''' + ZipPath + ''' -UseBasicParsing' + #13#10 +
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
  if not (FileExists(AppDir + '\python\python312.dll') and
          FileExists(AppDir + '\python\Lib\site-packages\yt_dlp\__init__.py')) then
  begin
    Result := 'Os componentes do Python baixados estao incompletos. O LomaTunes nao foi instalado.';
    Exit;
  end;
  FileCopy(AppDir + '\python\python312.dll', AppDir + '\python312.dll', False);
  FileCopy(AppDir + '\python\vcruntime140.dll', AppDir + '\vcruntime140.dll', False);
  FileCopy(AppDir + '\python\vcruntime140_1.dll', AppDir + '\vcruntime140_1.dll', False);
end;
#endif

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
#ifdef OnlineInstaller
  if not WinAppRuntime18Installed then
    Result := DownloadMicrosoftPrerequisite(
      'https://aka.ms/windowsappsdk/1.8/latest/windowsappruntimeinstall-x64.exe',
      'windowsappruntimeinstall-x64.exe', 'Windows App SDK Runtime 1.8');
  if (Result = '') and not WinAppRuntime18Installed then
    Result := InstallPrerequisite('windowsappruntimeinstall-x64.exe', '--quiet',
      'Windows App SDK Runtime 1.8');
  if (Result = '') and not VCRedistInstalled then
    Result := DownloadMicrosoftPrerequisite(
      'https://aka.ms/vc14/vc_redist.x64.exe',
      'vc_redist.x64.exe', 'Microsoft Visual C++ Redistributable');
  if (Result = '') and not VCRedistInstalled then
    Result := InstallPrerequisite('vc_redist.x64.exe',
      '/install /quiet /norestart', 'Microsoft Visual C++ Redistributable');
  if Result = '' then
    Result := InstallPythonPayload;
#else
  if not WinAppRuntime18Installed then
    Result := InstallPrerequisite('windowsappruntimeinstall-x64.exe', '--quiet',
      'Windows App SDK Runtime 1.8');
  if (Result = '') and not VCRedistInstalled then
    Result := InstallPrerequisite('vc_redist.x64.exe',
      '/install /quiet /norestart', 'Microsoft Visual C++ Redistributable');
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
