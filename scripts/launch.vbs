' CursorMind hidden launcher.
' Uses WMI Win32_Process.Create with ShowWindow=0: Windows 11 would otherwise host the
' PowerShell console in a visible Windows Terminal window even with -WindowStyle Hidden.
' Shortcut target: wscript.exe  <project>\scripts\launch.vbs
Option Explicit

Dim fso, here, root, ps1, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(here)
ps1 = root & "\scripts\start.ps1"
cmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & ps1 & """"

On Error Resume Next
Dim locator, svc, startup, proc, rc
Set locator = CreateObject("WbemScripting.SWbemLocator")
Set svc = locator.ConnectServer(".", "root\cimv2")
Set startup = svc.Get("Win32_ProcessStartup").SpawnInstance_
startup.ShowWindow = 0
Set proc = svc.Get("Win32_Process")
rc = proc.Create(cmd, root, startup)

If Err.Number <> 0 Or rc <> 0 Then
  ' WMI 不可用时退回普通隐藏启动（可能仍会被 Windows Terminal 显示一次）
  On Error Resume Next
  Dim sh
  Set sh = CreateObject("WScript.Shell")
  sh.Run cmd, 0, False
  If Err.Number <> 0 Then
    MsgBox "CursorMind 启动失败: " & Err.Description, 16, "CursorMind"
  End If
End If