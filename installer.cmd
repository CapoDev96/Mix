:<<'::END_WINDOWS'
@echo off
rem ======================================================================
rem  INSTALL MIX ON THIS COMPUTER
rem  ONE FILE FOR EVERY SYSTEM:
rem    Windows       : double-click this file.
rem    macOS / Linux : in a terminal opened in this folder:  sh installer.cmd
rem  Options        : -All -Yes -Language fr -Uninstall   /   --all --yes --language fr --uninstall
rem  (cmd.exe reads this part; sh skips it and reads the end of the file.)
rem ======================================================================
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\installer.ps1" %*
pause
exit /b
::END_WINDOWS
# ---- macOS / Linux: every line ends with " #" (Windows line endings are harmless) ---- #
cd "$(dirname "$0")" || exit 1 #
case "$(uname -s)" in Darwin) echo "  System: macOS" ;; Linux) echo "  System: Linux" ;; *) echo "  Unknown system: $(uname -s)" ;; esac #
command -v bash >/dev/null 2>&1 || { echo "  bash was not found: install it then run this again."; exit 1; } #
exec bash tools/install.sh "$@" #
