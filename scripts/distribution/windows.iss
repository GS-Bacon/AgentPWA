; ZIP と同じファイルだけをユーザー単位で登録する。
[Setup]
AppId=GS-Bacon.AgentPWA
AppName=AgentPWA
AppVersion={#Version}
AppPublisher=GS-Bacon
DefaultDirName={localappdata}\Programs\AgentPWA
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableFinishedPage=yes
ShowLanguageDialog=no
CloseApplications=no
RestartApplications=no
OutputDir={#Destination}
OutputBaseFilename=AgentPWA-{#Version}-windows-x64-Setup
Compression=lzma2/fast
SolidCompression=yes

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
Name: "ja"; MessagesFile: "compiler:Languages\Japanese.isl"

[CustomMessages]
en.Busy=AgentPWA or its bundled AIDB may still be running. Finish your work and close them before retrying.
ja.Busy=AgentPWA または同梱の AIDB を使用中の可能性があります。作業を終えて両方を閉じてから再実行してください。

[Files]
Source: "{#Payload}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{userprograms}\AgentPWA\AgentPWA"; Filename: "{app}\start-windows.cmd"; WorkingDir: "{app}"
Name: "{userprograms}\AgentPWA\AgentPWA Setup"; Filename: "{app}\setup-windows.cmd"; WorkingDir: "{app}"

[Run]
Filename: "{app}\setup-windows.cmd"; WorkingDir: "{app}"; Flags: shellexec nowait skipifsilent; Check: FirstInstall

[Code]
var
  Fresh: Boolean;

function FirstInstall: Boolean;
begin
  Result := Fresh;
end;

function OpenExisting(Name: String; Access, Share, Security, Disposition, Flags, Template: LongWord): Integer;
  external 'CreateFileW@kernel32.dll stdcall';
function ReleaseFile(Handle: Integer): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';

// Hub と常駐中の AIDB は同じ node.exe を使う。排他確認に失敗したら何も停止しない。
function RuntimeAvailable: Boolean;
var
  FileName: String;
  Handle: Integer;
begin
  FileName := ExpandConstant('{app}\runtime\node.exe');
  Result := not FileExists(FileName);
  if Result then exit;
  Handle := OpenExisting(FileName, $40000000, 0, 0, 3, 0, 0);
  Result := Handle <> -1;
  if Result then ReleaseFile(Handle);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Fresh := not FileExists(ExpandConstant('{app}\version.json'));
  Result := '';
  if not RuntimeAvailable then Result := CustomMessage('Busy');
end;

function InitializeUninstall: Boolean;
begin
  Result := RuntimeAvailable;
  if not Result then
    SuppressibleMsgBox(CustomMessage('Busy'), mbError, MB_OK, IDOK);
end;

// 同じ場所にこの版の setup が書いた起動ファイルだけを解除する。編集済みや別の版の登録は残す。
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Startup, Folder, Expected: String;
  Existing: AnsiString;
begin
  if CurUninstallStep <> usUninstall then exit;
  Startup := ExpandConstant('{userstartup}\AgentPWA Hub.cmd');
  Folder := ExpandConstant('{app}');
  StringChangeEx(Folder, '%', '%%', True);
  Expected := '@echo off'#13#10'chcp 65001 >nul'#13#10'setlocal DisableDelayedExpansion'#13#10 +
    'cd /d "' + Folder + '" || exit /b 1'#13#10 +
    'start "AgentPWA Hub" /min "runtime\node.exe" packages\hub\dist\main.mjs'#13#10;
  if LoadStringFromFile(Startup, Existing) and (Existing = Utf8Encode(Expected)) then
    DeleteFile(Startup);
end;
