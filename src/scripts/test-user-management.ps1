# Local API only. Mutates ONLY buyer2@example.com and seller2@example.com;
# restores their original active state and signs out in finally.
& {
    $ErrorActionPreference = "Stop"
    $base = "http://localhost:5000"
    $origin = @{ Origin = "http://localhost:3000" }
    $checks = [System.Collections.Generic.List[string]]::new()
    $adminPassword = $null
    $demoPassword = $null
    $admin = $null
    $buyer = $null
    $seller = $null
    $bannedLogin = $null
    $buyerId = $null
    $sellerId = $null
    $restoreBuyer = $false
    $restoreSeller = $false

    function Login-Account($email, $securePassword) {
        $body = @{ email = $email; password = [System.Net.NetworkCredential]::new("", $securePassword).Password } | ConvertTo-Json
        $login = Invoke-RestMethod -Uri "$base/api/auth/sign-in/email" -Method Post -Headers $origin -ContentType "application/json" -Body $body -SessionVariable cookies
        try {
            $jwt = (Invoke-RestMethod -Uri "$base/api/auth/token" -Headers $origin -WebSession $cookies).token
            if (-not $jwt) { throw "No JWT returned for $email" }
            return @{ Headers = @{ Authorization = "Bearer $jwt" }; Cookies = $cookies; Login = $login.user }
        }
        catch {
            try { Invoke-RestMethod -Uri "$base/api/auth/sign-out" -Method Post -Headers $origin -WebSession $cookies | Out-Null } catch {}
            throw
        }
    }

    function Logout-Account($login) {
        if ($login) {
            try { Invoke-RestMethod -Uri "$base/api/auth/sign-out" -Method Post -Headers $origin -WebSession $login.Cookies | Out-Null }
            catch { Write-Warning "Session cleanup returned an error. Check local sessions." }
        }
    }

    function Check($condition, $label) {
        if (-not $condition) { throw "FAIL: $label" }
        [void]$checks.Add($label)
        Write-Host "PASS: $label" -ForegroundColor Green
    }

    function Expect-Status($method, $path, $headers, $expected, $body = $null) {
        $request = @{ Uri = "$base$path"; Method = $method; Headers = $headers; UseBasicParsing = $true; ErrorAction = "Stop" }
        if ($null -ne $body) {
            $request.ContentType = "application/json"
            $request.Body = $body | ConvertTo-Json -Compress
        }
        try { $status = [int](Invoke-WebRequest @request).StatusCode }
        catch {
            if (-not $_.Exception.Response) { throw }
            $status = [int]$_.Exception.Response.StatusCode
        }
        Check ($status -eq $expected) "$method $path returns $expected (actual $status)"
    }

    function Set-Ban($id, $value, $reason) {
        Invoke-RestMethod -Uri "$base/api/v1/admin/users/$id/ban" -Method Patch -Headers $admin.Headers -ContentType "application/json" -Body (@{ isBanned = $value; reason = $reason } | ConvertTo-Json)
    }

    function Set-Suspension($id, $value, $reason) {
        Invoke-RestMethod -Uri "$base/api/v1/admin/sellers/$id/suspension" -Method Patch -Headers $admin.Headers -ContentType "application/json" -Body (@{ sellerSuspended = $value; reason = $reason } | ConvertTo-Json)
    }

    try {
        $adminPassword = Read-Host "Demo Admin password (admin@example.com)" -AsSecureString
        $demoPassword = Read-Host "Demo Seller and Buyer password" -AsSecureString
        $admin = Login-Account "admin@example.com" $adminPassword
        $buyer = Login-Account "buyer2@example.com" $demoPassword
        $seller = Login-Account "seller2@example.com" $demoPassword
        Check ($admin.Login.role -eq "admin") "Demo admin login"
        Check ($buyer.Login.role -eq "buyer") "Demo buyer login"
        Check ($seller.Login.role -eq "seller") "Demo seller login"

        Expect-Status Get "/api/v1/admin/users" @{} 401
        Expect-Status Get "/api/v1/admin/users" $buyer.Headers 403
        Expect-Status Get "/api/v1/admin/sellers" $seller.Headers 403

        $buyerId = $buyer.Login.id
        $sellerId = $seller.Login.id
        $adminId = $admin.Login.id

        $list = Invoke-RestMethod -Uri "$base/api/v1/admin/users?search=buyer2%40example.com&role=buyer&status=active&page=1&limit=10" -Headers $admin.Headers
        Check (@($list.data | Where-Object { $_.id -eq $buyerId }).Count -eq 1) "Search, role filter, status filter, pagination"

        $buyerDetails = Invoke-RestMethod -Uri "$base/api/v1/admin/users/$buyerId" -Headers $admin.Headers
        Check ($buyerDetails.data.email -eq "buyer2@example.com" -and $buyerDetails.data.isBanned -eq $false) "Buyer detail; active demo fixture"
        $sellerDetails = Invoke-RestMethod -Uri "$base/api/v1/admin/sellers/$sellerId" -Headers $admin.Headers
        Check ($sellerDetails.data.email -eq "seller2@example.com" -and $sellerDetails.data.sellerStatus -eq "approved" -and $sellerDetails.data.sellerSuspended -eq $false -and $sellerDetails.data.isBanned -eq $false) "Seller detail; approved active fixture"
        Expect-Status Get "/api/v1/admin/sellers/$buyerId" $admin.Headers 404
        Expect-Status Patch "/api/v1/users/me" $buyer.Headers 400 @{ role = "admin" }
        Expect-Status Patch "/api/v1/admin/users/$buyerId/ban" $buyer.Headers 403 @{ isBanned = $true; reason = "Denied demo test" }
        Expect-Status Patch "/api/v1/admin/users/$adminId/ban" $admin.Headers 403 @{ isBanned = $true; reason = "Self-ban denied test" }
        Expect-Status Patch "/api/v1/admin/users/$buyerId/ban" $admin.Headers 400 @{ isBanned = "true"; reason = "Invalid boolean test" }
        Expect-Status Get "/api/v1/seller/check" $seller.Headers 200

        $restoreBuyer = $true
        $ban = Set-Ban $buyerId $true "Automated development ban test"
        Check ($ban.success -and $ban.changed -and $ban.data.isBanned) "Admin bans buyer"
        $repeat = Set-Ban $buyerId $true "Repeated development ban test"
        Check ($repeat.success -and -not $repeat.changed) "Repeated ban is idempotent"
        Expect-Status Get "/api/v1/auth/me" $buyer.Headers 401
        $bannedList = Invoke-RestMethod -Uri "$base/api/v1/admin/users?search=buyer2%40example.com&status=banned" -Headers $admin.Headers
        Check (@($bannedList.data | Where-Object { $_.id -eq $buyerId }).Count -eq 1) "Banned status filter"

        # Better Auth still permits login; business API rejects banned accounts.
        $bannedLogin = Login-Account "buyer2@example.com" $demoPassword
        Expect-Status Get "/api/v1/users/me" $bannedLogin.Headers 403
        Logout-Account $bannedLogin
        $bannedLogin = $null

        $unban = Set-Ban $buyerId $false "Automated development unban test"
        Check ($unban.success -and -not $unban.data.isBanned) "Admin unbans buyer"
        $restoreBuyer = $false
        Expect-Status Get "/api/v1/auth/me" $buyer.Headers 401
        Logout-Account $buyer
        $buyer = Login-Account "buyer2@example.com" $demoPassword
        Expect-Status Get "/api/v1/users/me" $buyer.Headers 200

        $restoreSeller = $true
        $suspend = Set-Suspension $sellerId $true "Automated development seller suspension test"
        Check ($suspend.success -and $suspend.changed -and $suspend.data.sellerSuspended) "Admin suspends seller"
        Expect-Status Get "/api/v1/seller/check" $seller.Headers 403
        Expect-Status Get "/api/v1/users/me" $seller.Headers 200
        $restored = Set-Suspension $sellerId $false "Automated development seller restore test"
        Check ($restored.success -and -not $restored.data.sellerSuspended) "Admin restores seller"
        $restoreSeller = $false
        Expect-Status Get "/api/v1/seller/check" $seller.Headers 200

        Write-Host "ALL $($checks.Count) USER MANAGEMENT CHECKS PASSED" -ForegroundColor Green
    }
    finally {
        if ($admin -and $restoreSeller -and $sellerId) {
            try { Set-Suspension $sellerId $false "Development test cleanup" | Out-Null }
            catch { Write-Warning "Automatic seller restore failed. Restore seller2@example.com manually before testing." }
        }
        if ($admin -and $restoreBuyer -and $buyerId) {
            try { Set-Ban $buyerId $false "Development test cleanup" | Out-Null }
            catch { Write-Warning "Automatic buyer unban failed. Unban buyer2@example.com manually before testing." }
        }
        Logout-Account $bannedLogin
        Logout-Account $seller
        Logout-Account $buyer
        Logout-Account $admin
        if ($adminPassword) { $adminPassword.Dispose() }
        if ($demoPassword) { $demoPassword.Dispose() }
    }
}
