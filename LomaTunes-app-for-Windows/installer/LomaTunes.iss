; LomaTunes for Windows - traditional per-user installer (Inno Setup 6).
;
; The app is an unpackaged Win32 executable (no MSIX, no package identity,
; no certificate to install by hand). This setup copies the distribution
; folder prepared by scripts\prepare-distribution.ps1 into
; %LOCALAPPDATA%\Programs\LomaTunes and silently installs the official
; Microsoft prerequisites embedded below when they are missing:
;   - Windows App SDK Runtime 1.8 x64 (framework-dependent deployment)
;   - Visual C++ Redistributable x64
; Prerequisite installers are downloaded and signature-verified at build
; time by scripts\download-prereqs.ps1 into installer\prereqs\ (never
; committed). Elevation is requested only for a prerequisite that
; actually needs installing; the app itself always installs per-user.
;
; Build: ISCC.exe /DAppVersion=1.0.0 installer\LomaTunes.iss
; Output: installer\Output\LomaTunes-Setup.exe
; The installer is unsigned (no commercial code-signing certificate).

#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#define DistDir "..\dist\LomaTunes"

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
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
; Whole distribution folder (exe, Bundle, python, python-app, DLLs).
Source: "{#DistDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion
; Embedded official prerequisites: extracted to {tmp} on demand by the
; code below, never installed into the app folder.
Source: "prereqs\windowsappruntimeinstall-x64.exe"; Flags: dontcopy
Source: "prereqs\vc_redist.x64.exe"; Flags: dontcopy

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
  ExtractTemporaryFile(FileName);
  Path := ExpandConstant('{tmp}\') + FileName;
  Log('Installing prerequisite: ' + DisplayName);
  if not ShellExec('runas', Path, Params, '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Result := 'Nao foi possivel iniciar a instalacao de ' + DisplayName + '.'
  else if (ResultCode <> 0) and (ResultCode <> 1638) and (ResultCode <> 3010) then
    { 1638 = newer version already present, 3010 = success, reboot advised }
    Result := 'A instalacao de ' + DisplayName + ' falhou (codigo ' +
      IntToStr(ResultCode) + '). O LomaTunes nao foi instalado.';
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not WinAppRuntime18Installed then
    Result := InstallPrerequisite('windowsappruntimeinstall-x64.exe', '--quiet',
      'Windows App SDK Runtime 1.8');
  if (Result = '') and not VCRedistInstalled then
    Result := InstallPrerequisite('vc_redist.x64.exe',
      '/install /quiet /norestart', 'Microsoft Visual C++ Redistributable');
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
