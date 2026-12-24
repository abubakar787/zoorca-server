# ZOORCA — User Management Update

Apply to the server source supplied in zoorca-source-review.zip. This package contains changed files only, not a full source tree.
No dependency updates or environment changes are required. Before replacing files, stop the development server and back up your existing src and scripts directories (or ensure a clean Git commit).

## Changed API behavior

- GET /api/v1/admin/users supports search, role, status=active|banned, sellerStatus, page, limit.
- GET /api/v1/admin/users/:id returns the current profile; order summary belongs to the future Orders module.
- PATCH /api/v1/admin/users/:id/ban accepts {"isBanned":true,"reason":"..."} (false to unban).
- GET /api/v1/admin/sellers supports the same filters, fixed seller role.
- GET /api/v1/admin/sellers/:id returns a seller profile.
- PATCH /api/v1/admin/sellers/:id/suspension accepts {"sellerSuspended":true,"reason":"..."} (false to restore).
- GET /api/v1/seller/check now requires approved and unsuspended seller status.
- All Admin routes require a live verified JWT, active session and current Admin role.

Security: existing Admin accounts cannot be banned through these routes. Both ban and unban revoke existing sessions. A ban is enforced on ZOORCA business APIs; Better Auth login is not disabled by this update. Seller suspension does not revoke the buyer-capable session. State, session revocation (when applicable) and audit event are committed in one MongoDB transaction, which requires a replica set or sharded deployment. No nontransactional fallback. Audit records contain the reason, actor, resource and timestamp, but no passwords or tokens. Repeated identical status updates are no-ops.

Legacy seller accounts without approved status fail closed. The seed-created demo sellers have approved status. Actual seller application/verification, seller promotion, notification, order history, email/password change, password reset and R2 storage remain separate work.

## Local verification

From the server project root after extracting:
1. npm run typecheck
2. npm run build
3. npm run dev
4. In a second PowerShell terminal run: & .\scripts\test-user-management.ps1
   If local script policy blocks execution, open the file and paste its contents in the terminal.
   Use the previous demo admin password and shared demo seller/buyer password, not the real Gmail password.
   Tests mutate buyer2@example.com and seller2@example.com only, verify denial and restore their initial active states in finally. Do not run on a live site.
5. In MongoDB zoorca_dev, auditEvents should contain user.ban, user.unban, seller.suspend, seller.restore after a successful test. If a test is interrupted, check the two demo users' state and review cleanup warnings.

The Typescript syntax and in-memory state-change mock checks were verified during preparation; live MongoDB integration, full TypeScript typecheck and PowerShell execution must be verified locally with your dependencies and database.
