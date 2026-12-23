@echo off
setlocal
set "AFTERSHOW_ROOT=%~dp0.."
where python >nul 2>&1
if errorlevel 1 (
  echo Python 3.10 or later is required.
  pause
  exit /b 1
)
if not exist "%AFTERSHOW_ROOT%\work\ocr_runtime\rapidocr\__init__.py" (
  python -m pip install --target "%AFTERSHOW_ROOT%\work\ocr_runtime" "rapidocr==3.10.0" "onnxruntime>=1.18,<2"
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
powershell -NoProfile -Command "$u='http://127.0.0.1:18746'; function Up { try { (Invoke-RestMethod ($u+'/health') -TimeoutSec 1).app -eq 'aftershow-rapidocr' } catch { $false } }; if (-not (Up)) { $q=[char]34; $p=Join-Path $env:AFTERSHOW_ROOT 'work\aftershow_ocr.py'; Start-Process -FilePath (Get-Command python.exe).Source -ArgumentList ($q+$p+$q) -WindowStyle Hidden; for ($i=0; $i -lt 30 -and -not (Up); $i++) { Start-Sleep -Milliseconds 200 } }; if (Up) { Start-Process ($u+'/') } else { exit 1 }"
if errorlevel 1 (
  echo The local OCR service could not be started on port 18746.
  pause
)
