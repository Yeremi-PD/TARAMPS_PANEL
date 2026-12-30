@echo off
title Tablet Muisca X10G - scrcpy (FIXED)
cd /d "%~dp0"
set "ADB=%~dp0_tools\scrcpy\scrcpy-win64-v5.2\adb.exe"
set "SCRCPY=%~dp0_tools\scrcpy\scrcpy-win64-v5.2\scrcpy.exe"
echo ============================================
echo  Tablet Muisca X10G (serial 122766) - scrcpy FIXED
echo  ADB = %ADB%
echo ============================================
echo --- Estado ADB (debe decir "device", no "unauthorized") ---
"%ADB%" devices
"%ADB%" devices -l
echo.
echo Lanzando scrcpy...
"%SCRCPY%" --serial=122766 --stay-awake --window-title="Tablet Muisca (122766)"
if errorlevel 1 (
  echo.
  echo scrcpy termino con error. Revisa: cable USB, tablet desbloqueada
  echo y permiso "Permitir depuracion USB" aceptado en la tablet.
  pause
)
