# Публичный запуск платформы с этого компьютера через туннель Cloudflare.
#
#   powershell -ExecutionPolicy Bypass -File scripts\public.ps1 setup   # один раз
#   powershell -ExecutionPolicy Bypass -File scripts\public.ps1 start   # каждый раз
#
# setup: создаёт backend\.public.env (свой ключ шифрования ПДн, отдельная
#        схема базы «live», NODE_ENV=production, порт 3002), применяет схему,
#        загружает профстандарты и создаёт учётную запись эксперта.
# start: запускает сервер и туннель; в окне появится адрес
#        https://<случайное-имя>.trycloudflare.com — его и отправляйте.
#
# Данные публичного запуска хранятся отдельно от данных разработки и тестов
# (схема «live»). Файл .public.env не попадает в git; без ключа из него
# зашифрованные данные участников не прочитать — сохраните его копию.
#
# Туннель работает по HTTP/2 поверх TCP 443: QUIC (UDP 7844) во многих
# сетях, в том числе российских, заблокирован.

param([ValidateSet("setup", "start")][string]$Command = "start")
$ErrorActionPreference = "Stop"
$Backend = Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $Backend ".public.env"
Set-Location $Backend

if (-not (Test-Path $EnvFile)) {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $key = -join ($bytes | ForEach-Object { $_.ToString("x2") })
  @(
    "PII_ENCRYPTION_KEY=$key",
    "DATABASE_URL=postgresql://hr_poc_app:hr_poc_app_dev@localhost:5432/hr_poc?options=-c%20search_path%3Dlive",
    "NODE_ENV=production",
    "PORT=3002"
  ) | Set-Content -Encoding ascii $EnvFile
  Write-Host "Создан $EnvFile с новым ключом шифрования. Сохраните копию этого файла в надёжном месте." -ForegroundColor Yellow
}
foreach ($line in Get-Content $EnvFile) {
  if ($line -match "^\s*([A-Z_]+)=(.*)$") { Set-Item -Path "Env:$($Matches[1])" -Value $Matches[2] }
}

if ($Command -eq "setup") {
  node src/migrate.js
  if ($LASTEXITCODE -ne 0) { throw "Не удалось применить схему базы данных" }
  node src/seed.js
  if ($LASTEXITCODE -ne 0) { throw "Не удалось загрузить профстандарты" }
  Write-Host ""
  Write-Host "Учётная запись эксперта (для кабинета /expert):" -ForegroundColor Cyan
  $name = Read-Host "Имя и фамилия"
  $email = Read-Host "Email"
  $secure = Read-Host "Пароль (не короче 10 символов)" -AsSecureString
  $password = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  node src/create-expert.js $name $email $password
  if ($LASTEXITCODE -ne 0) { throw "Эксперт не создан" }
  Write-Host "Готово. Запуск: powershell -ExecutionPolicy Bypass -File scripts\public.ps1 start" -ForegroundColor Green
  exit 0
}

$cloudflared = Get-Command cloudflared -ErrorAction SilentlyContinue
if (-not $cloudflared) {
  Write-Host "Не найден cloudflared. Установите его командой:" -ForegroundColor Red
  Write-Host "  winget install --id Cloudflare.cloudflared"
  Write-Host "и откройте новое окно PowerShell."
  exit 1
}

$server = Start-Process -FilePath "node" -ArgumentList "src/server.js" -WorkingDirectory $Backend -NoNewWindow -PassThru
Start-Sleep -Seconds 2
if ($server.HasExited) { throw "Сервер не запустился — смотрите сообщение выше" }
Write-Host ""
Write-Host "Сервер запущен на http://localhost:$env:PORT. Запускаю туннель..." -ForegroundColor Cyan
Write-Host "Публичный адрес появится ниже в строке с trycloudflare.com." -ForegroundColor Cyan
Write-Host "Ссылки-приглашения создаются в кабинете эксперта: <адрес>/expert -> Исследование." -ForegroundColor Cyan
Write-Host "Остановка: Ctrl+C." -ForegroundColor Cyan
Write-Host ""
try {
  & $cloudflared.Source tunnel --no-autoupdate --protocol http2 --url "http://localhost:$env:PORT"
} finally {
  if (-not $server.HasExited) { Stop-Process -Id $server.Id -Force }
}
