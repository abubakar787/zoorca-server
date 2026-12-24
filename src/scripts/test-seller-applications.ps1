$ErrorActionPreference = "Stop"
$existing = $env:ZOORCA_DEMO_ADMIN_PASSWORD
$secure = Read-Host "Demo Admin password (admin@example.com)" -AsSecureString
try {
    $env:ZOORCA_DEMO_ADMIN_PASSWORD = [System.Net.NetworkCredential]::new("", $secure).Password
    npx --no-install tsx src/scripts/testSellerApplications.ts
    if ($LASTEXITCODE -ne 0) { throw "Seller application checks failed; see sanitized output above." }
} finally {
    if ($null -eq $existing) {
        Remove-Item Env:ZOORCA_DEMO_ADMIN_PASSWORD -ErrorAction SilentlyContinue
    } else {
        $env:ZOORCA_DEMO_ADMIN_PASSWORD = $existing
    }
    $secure.Dispose()
}
