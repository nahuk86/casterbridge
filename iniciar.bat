@echo off
cd /d "%~dp0"

echo.
echo  ========================================
echo   ChromeCaster - Iniciando servidor...
echo  ========================================
echo.
echo  Carpeta: %cd%
echo.

:: Abrir puerto 3000 en el firewall de Windows (necesario para que el Chromecast acceda)
echo  Configurando firewall de Windows para el puerto 3000...
netsh advfirewall firewall delete rule name="ChromeCaster" >nul 2>&1
netsh advfirewall firewall add rule name="ChromeCaster" dir=in action=allow protocol=TCP localport=3000 >nul 2>&1
if errorlevel 1 (
    echo.
    echo  AVISO: No se pudo configurar el firewall automaticamente.
    echo  Ejecuta este archivo como Administrador para que el Chromecast
    echo  pueda acceder al servidor.
    echo.
) else (
    echo  Firewall OK - puerto 3000 habilitado.
)
echo.

if not exist "node_modules\" (
    echo  Instalando dependencias, espera un momento...
    echo.
    npm install
    if errorlevel 1 (
        echo.
        echo  ERROR: Fallo npm install. Verificar que Node.js este instalado.
        echo  Descargalo de: https://nodejs.org
        echo.
        pause
        exit /b 1
    )
    echo.
)

echo  Servidor en http://localhost:3000
echo  Presiona Ctrl+C para detener.
echo.
node server.js
if errorlevel 1 (
    echo.
    echo  El servidor se detuvo con un error. Ver mensaje arriba.
)
echo.
pause
