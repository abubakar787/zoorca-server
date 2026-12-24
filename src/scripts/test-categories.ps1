$ErrorActionPreference = "Stop"
$oldAdmin = $env:ZOORCA_DEMO_ADMIN_PASSWORD
$oldBuyer = $env:ZOORCA_DEMO_USER_PASSWORD
$admin = $null
$buyer = $null
try {
    $admin = Read-Host "Demo Admin password (admin@example.com)" -AsSecureString
    $buyer = Read-Host "Demo Buyer password (buyer1@example.com)" -AsSecureString
    $env:ZOORCA_DEMO_ADMIN_PASSWORD = [System.Net.NetworkCredential]::new("", $admin).Password
    $env:ZOORCA_DEMO_USER_PASSWORD = [System.Net.NetworkCredential]::new("", $buyer).Password
    npx --no-install tsx src/scripts/testCategories.ts
    if ($LASTEXITCODE -ne 0) { throw "Category checks failed; see sanitized output above." }
} finally {
    if ($null -eq $oldAdmin) { Remove-Item Env:ZOORCA_DEMO_ADMIN_PASSWORD -ErrorAction SilentlyContinue }
    else { $env:ZOORCA_DEMO_ADMIN_PASSWORD = $oldAdmin }
    if ($null -eq $oldBuyer) { Remove-Item Env:ZOORCA_DEMO_USER_PASSWORD -ErrorAction SilentlyContinue }
    else { $env:ZOORCA_DEMO_USER_PASSWORD = $oldBuyer }
    if ($admin) { $admin.Dispose() }
    if ($buyer) { $buyer.Dispose() }
}
