' Double-click to open the agent workbench (starts a hidden local server, then opens the window)
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
sh.Run "node """ & dir & "\server.js"" --open", 0, False
