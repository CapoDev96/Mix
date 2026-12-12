@echo off
rem Builds mix into dist\Mix\ (Mix.exe + _internal\) and dist\Mix-windows.zip
rem Folder format (--onedir): starts in a few seconds, where a --onefile exe unpacks itself at every launch.
rem Requires: pip install -r requirements.txt pyinstaller
rem Optional arguments (used by the installer): <python.exe> <dist folder> <work folder>
setlocal
set ROOT=%~dp0..
for %%I in ("%ROOT%") do set ROOT=%%~fI
set PY=%~1
if "%PY%"=="" set PY=python
set DIST=%~2
if "%DIST%"=="" set DIST=%ROOT%\dist
set WORK=%~3
if "%WORK%"=="" set WORK=%TEMP%\mix_build
rem faster-whisper and ctranslate2 are collected whole; heavy libraries it never uses are left out
"%PY%" -m PyInstaller --noconfirm --onedir --windowed --name Mix --log-level WARN ^
  --icon "%ROOT%\ui\icon.ico" --add-data "%ROOT%\ui;ui" ^
  --collect-all faster_whisper --collect-binaries ctranslate2 --collect-submodules ctranslate2 ^
  --collect-binaries onnxruntime --hidden-import onnxruntime ^
  --exclude-module torch --exclude-module torchaudio --exclude-module torchvision --exclude-module scipy --exclude-module matplotlib --exclude-module pandas --exclude-module sympy --exclude-module transformers --exclude-module tensorflow --exclude-module sklearn --exclude-module numba --exclude-module llvmlite --exclude-module whisper --exclude-module tiktoken --exclude-module IPython --exclude-module jedi --exclude-module cv2 --exclude-module PyQt5 --exclude-module PyQt6 --exclude-module PySide2 --exclude-module PySide6 --exclude-module tkinter --exclude-module notebook --exclude-module jupyter --exclude-module pytest ^
  --distpath "%DIST%" --workpath "%WORK%" --specpath "%WORK%" ^
  "%ROOT%\mix.py"
if errorlevel 1 (echo. & echo The build failed. & exit /b 1)
if exist "%DIST%\Mix-windows.zip" del "%DIST%\Mix-windows.zip"
rem Windows' own tar (the one from Git cannot make zip files)
"%SystemRoot%\System32\tar.exe" -a -cf "%DIST%\Mix-windows.zip" -C "%DIST%" Mix
if errorlevel 1 (echo. & echo The zip could not be created. & exit /b 1)
echo. & echo Ready: %DIST%\Mix\Mix.exe  (and Mix-windows.zip for the Releases)
