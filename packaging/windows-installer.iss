; Windows installer: dist\SecondMe (built with: pyinstaller packaging/secondme.spec) -> dist\SecondMe-Setup.exe
;   ISCC /DVersion=1.2.3 packaging\windows-installer.iss          (Inno Setup 6.5 or newer)
; It installs for the current user, so nobody needs administrator rights.

[Setup]
AppId={{4C0A28A6-C98F-465D-A6AD-349B3ED54CB9}
AppName=SecondMe
AppVersion={#Version}
AppPublisher=en-labs-ai
DefaultDirName={autopf}\SecondMe
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
ChangesEnvironment=yes
CloseApplications=no
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
SetupIconFile=assets\secondme.ico
UninstallDisplayIcon={app}\SecondMe.exe
OutputDir=..\dist
OutputBaseFilename=SecondMe-Setup

[InstallDelete]
; An update must not leave old files (for example a removed database migration) next to the new ones.
Type: filesandordirs; Name: "{app}\_internal"

[Files]
Source: "..\dist\SecondMe\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion
; The window needs Microsoft Edge WebView2: Windows 11 has it, some Windows 10 computers don't.
Source: "https://go.microsoft.com/fwlink/p/?LinkId=2124703"; DestDir: "{tmp}"; DestName: "WebView2Setup.exe"; \
  ExternalSize: 1800000; Flags: external download ignoreversion deleteafterinstall; Check: NeedsWebView2

[Icons]
Name: "{autoprograms}\SecondMe"; Filename: "{app}\SecondMe.exe"; AppUserModelID: "SecondMe.Desktop"

[Run]
Filename: "{tmp}\WebView2Setup.exe"; Parameters: "/silent /install"; StatusMsg: "Installing Microsoft Edge WebView2..."; \
  Check: NeedsWebView2
Filename: "{app}\SecondMe.exe"; Description: "Open SecondMe"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\_internal"

[Code]
const
  WebView2 = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  RunAtLogin = 'Software\Microsoft\Windows\CurrentVersion\Run';

function NeedsWebView2: Boolean;
var
  Version: String;
begin
  Result := not (RegQueryStringValue(HKLM32, 'SOFTWARE\' + WebView2, 'pv', Version)
              or RegQueryStringValue(HKCU, 'Software\' + WebView2, 'pv', Version));
end;

{ SecondMe keeps running in the background: stop it before its files are replaced or removed. }
procedure StopSecondMe;
var
  ExitCode: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM SecondMe.exe /IM secondme-client.exe', '', SW_HIDE,
       ewWaitUntilTerminated, ExitCode);
  Sleep(1000);
end;

{ The user's PATH, so that `secondme-client` works in a terminal. }
procedure SetPath(Add: Boolean);
var
  Path, App: String;
  Position: Integer;
begin
  App := ExpandConstant('{app}');
  if not RegQueryStringValue(HKCU, 'Environment', 'Path', Path) then
    Path := '';
  Position := Pos(';' + Uppercase(App) + ';', ';' + Uppercase(Path) + ';');
  if Add and (Position = 0) then
  begin
    if (Path <> '') and (Path[Length(Path)] <> ';') then
      Path := Path + ';';
    RegWriteExpandStringValue(HKCU, 'Environment', 'Path', Path + App);
  end
  else if not Add and (Position > 0) then
  begin
    { together with the ";" before it (after it, when it is the first folder) }
    if Position > 1 then
      Position := Position - 1;
    Delete(Path, Position, Length(App) + 1);
    RegWriteExpandStringValue(HKCU, 'Environment', 'Path', Path);
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopSecondMe;
  Result := '';
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    SetPath(True);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Command: String;
begin
  if CurUninstallStep <> usUninstall then
    Exit;
  StopSecondMe;
  SetPath(False);
  { "Start at login", when it was turned on in the app }
  if RegQueryStringValue(HKCU, RunAtLogin, 'SecondMe', Command) and (Pos(ExpandConstant('{app}'), Command) > 0) then
    RegDeleteValue(HKCU, RunAtLogin, 'SecondMe');
end;
