# IdeaForce - Security Changes Summary

## Scope
This document summarizes the security hardening applied to the existing IdeaForce project while preserving the current design, screens, business flows, and suggestion management logic.

## Problems found before changes
- Admin login relied on a hardcoded password in the React app and localStorage.
- The server exposed all suggestions to anonymous callers.
- Critical admin actions were not protected by server-side authentication or authorization.
- Admin state was not validated on the server and could be bypassed.
- Environment variables and secrets were not centralized in a secure .env.example model.
- CORS and request validation were too permissive.

## Changes implemented
- Replaced the client-side password check with server-side login using bcrypt + JWT.
- JWTs are issued on successful admin login and stored in an HttpOnly cookie; admin requests require valid auth.
- Added server authorization middleware for all sensitive admin routes.
- Added a CSRF token to protect cookie-based admin sessions.
- Added rate limiting and request size limits to reduce brute-force and abuse risk.
- Added a secure admin bootstrap flow using environment variables without hardcoded secrets.
- Replaced public identity-only lookup with email OTP verification, expiration, attempt limits and hashed code storage; duplicate detection remains unchanged.
- Preserved suggestion form fields and duplicate review while adding server-side input validation and admin authorization.
- Added a .env.example template and updated .gitignore to avoid committing secrets.
- Added regression and isolated MongoDB/SMTP tests for authorization, validation, history, OTP and TLS; the full suite passed 46 tests on Node 22.14.0 on 2026-12-05.
- Upgraded Nodemailer to 10.6.1 and required STARTTLS for non-implicit-TLS SMTP connections, with certificate validation enabled.
- Pinned Node 22.14.0 for the prepared release. Render's current NODE_VERSION=20.0.0 must be updated in a separately approved deployment.

## Notes
- The existing screens and UX remain intact.
- No public suggestion form fields were removed.
- The duplicate detection logic remains in place and still allows manual review by an admin.
- The app will require administrators to set real environment values before production use.
- A current backup was verified separately: 5 proposals and 12 history entries matched the read-only source, BSON backup and local restore. No backup files or personal records are included in the repository.
