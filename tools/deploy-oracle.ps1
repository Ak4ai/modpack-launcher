param(
    [string]$OracleHost = "opc@163.176.79.94",
    [string]$SshKey = "$env:USERPROFILE\.ssh\mordred_oracle",
    [string]$RemoteDir = "/var/www/modpack"
)

Write-Host "=== Deploying distro-out to $OracleHost`:$RemoteDir ===" -ForegroundColor Cyan

if (-not (Test-Path "distro-out\distribution.json")) {
    Write-Host "distro-out\distribution.json nao encontrado. Rode 'npm run build:distro' primeiro." -ForegroundColor Red
    exit 1
}

# Ensure remote directory exists and is owned by ssh user
ssh -i $SshKey -o ConnectTimeout=10 -o StrictHostKeyChecking=no $OracleHost "sudo mkdir -p $RemoteDir && sudo chown -R `$USER:`$USER $RemoteDir"
if ($LASTEXITCODE -ne 0) {
    Write-Host "Falha ao conectar via SSH em $OracleHost." -ForegroundColor Red
    exit 1
}

# Upload files (uses tar over ssh for fast incremental-friendly streaming on Windows)
Write-Host "Enviando arquivos..." -ForegroundColor Yellow
tar -C distro-out -cf - . | ssh -i $SshKey -o StrictHostKeyChecking=no $OracleHost "tar -C $RemoteDir -xf -"
if ($LASTEXITCODE -ne 0) {
    Write-Host "Falha no envio dos arquivos." -ForegroundColor Red
    exit 1
}

Write-Host "Deploy concluido com sucesso! URL: https://163-176-79-94.sslip.io/modpack/distribution.json" -ForegroundColor Green
