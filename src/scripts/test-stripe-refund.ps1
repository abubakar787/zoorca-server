$ErrorActionPreference = "Stop"
if ((Read-Host "Type SANDBOX to confirm synthetic test payment and refund only") -cne "SANDBOX") { throw "Test cancelled" }
$accounts = [ordered]@{
    ZOORCA_DEMO_ADMIN_PASSWORD = "Demo Admin (admin@example.com)"
    ZOORCA_DEMO_BUYER_PASSWORD = "Demo Buyer (buyer1@example.com)"
    ZOORCA_DEMO_SELLER1_PASSWORD = "Demo Seller 1 (seller1@example.com)"
    ZOORCA_DEMO_SELLER2_PASSWORD = "Demo Seller 2 (seller2@example.com)"
}
$old = @{}
$secrets = @()
try {
    foreach ($key in $accounts.Keys) {
        $old[$key] = [Environment]::GetEnvironmentVariable($key, "Process")
    }
    foreach ($key in $accounts.Keys) {
        $secret = Read-Host "$($accounts[$key]) password" -AsSecureString
        $secrets += $secret
        [Environment]::SetEnvironmentVariable($key, [System.Net.NetworkCredential]::new("", $secret).Password, "Process")
    }
    npx --no-install tsx src/scripts/testStripeRefundLive.ts
    if ($LASTEXITCODE -ne 0) { throw "Stripe sandbox refund checks failed; see sanitized output above." }
} finally {
    foreach ($key in $accounts.Keys) {
        [Environment]::SetEnvironmentVariable($key, $old[$key], "Process")
    }
    foreach ($secret in $secrets) { if ($secret) { $secret.Dispose() } }
}
