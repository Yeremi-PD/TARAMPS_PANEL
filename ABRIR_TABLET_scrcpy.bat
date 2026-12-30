@echo off
title Tablet Muisca - scrcpy
cd /d "%~dp0"
echo ============================================
echo  Tablet Muisca (122766) - ver y controlar con scrcpy
echo  - Desbloquea la tablet y acepta "Permitir
echo    depuracion USB" si aparece el aviso.
echo  - Cierra esta ventana / la de scrcpy para salir.
echo  - Atajos scrcpy: MOD = Alt_L o Super_L
echo    MOD+h = Inicio, MOD+b = Atras, MOD+o = Apagar pantalla
echo ============================================
"%~dp0_tools\scrcpy\scrcpy-win64-v5.2\scrcpy.exe" --serial=122766 --stay-awake --window-title="Tablet Muisca (122766)"
echo.
echo scrcpy termino. Si dice "unauthorized": desbloquea la tablet y toca PERMITIR.
pause
