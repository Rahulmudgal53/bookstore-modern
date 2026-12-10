# Security Review: bookstore-modern

## Status

- Branch: `feature/github-oauth`
- All dependency advisories and the sessionless-JWT issue identified in this review are remediated.
- No merge to `main` was performed.
- This report contains no credentials, passwords, access tokens, or secret values.

## Executive summary

The baseline dependency audit contained five vulnerable package entries: two critical, two high, and one moderate. Compatible patches were applied without `npm audit fix --force`. The final full and production-only audits both report zero vulnerabilities.

OAuth account linking, state validation, session revocation, and refresh-token rotation are covered by integration tests. GitHub's local authorization redirect was checked for state, PKCE S256, and cookie flags. The real GitHub consent/callback was not completed; the user chose to skip sign-in after the GitHub sign-in page was opened.

## Dependency findings and remediation

| Package | Baseline severity | Dependency chain and exploitability | Remediation |
|---|---|---|---|
| `body-parser` | High | `express` -> `body-parser`. Crafted compressed request bodies could trigger denial of service through trailing bytes. The JSON body limit and rate limiting reduce exposure but are not a replacement for patching. | Updated to `2.4.0`; Express resolves to `5.2.1`. |
| `concurrently` | Critical | Direct development dependency, with the vulnerable `shell-quote` package in its CLI argument-handling chain. The repository's development script passes fixed commands; this is not an unauthenticated API command path. | Updated to `9.2.5` and moved to `devDependencies`. |
| `qs` | Moderate | Transitive under Express/body-parser. `qs.stringify` with `arrayFormat: comma` could throw on specially constructed array elements. No application path calling this stringify mode with untrusted input was found. | Updated to `6.17.2`. |
| `shell-quote` | Critical | Used by `concurrently`; a crafted token after a comment token could cause command injection when passed to its quoting function. The app does not expose this as a request-handling path; the project scripts use fixed commands. | Updated to `1.12.0`. |
| `vite` | High | Direct development dependency. The advisories included Windows editor command/argument handling and dev-server middleware or file exposure cases. The dev server listens on network interfaces for local device testing, so vulnerable versions were not retained. | Updated to `8.4.2`, including the compatible transitive fixes. |

The audit baseline was reconstructed from the original tracked manifest and lockfile: 5 total findings (2 critical, 2 high, 1 moderate). The final dependency tree confirms the patched versions above.

## Application security finding

Legacy signed access JWTs without a session ID were previously accepted. They could not be tied to, or revoked with, an active server-side session. Authentication now rejects tokens without a session ID and checks that the referenced database session is active. A regression test verifies that a legacy token receives `401`.

## Authentication controls reviewed

- **OAuth state and CSRF:** State is generated from 32 random bytes, kept server-side with a 10-minute expiry, compared to the callback cookie using a constant-time comparison, and consumed once. The state cookie is HTTP-only, `SameSite=Lax`, and scoped to the provider callback path. Invalid and mismatched state tests pass.
- **PKCE:** Both providers use `S256`; the verifier is stored with the pending server-side state and included in token exchange. The live GitHub authorization redirect returned an S256 challenge of the expected length.
- **Email verification and account linking:** GitHub uses a verified provider email; Google requires `email_verified`. Matching email addresses are not linked automatically. A collision returns an account-exists error. Linking requires an active authenticated session, rejects identities already owned by another user, and preserves existing role and password data.
- **Registration and roles:** New social accounts receive the customer role. Authorization reads the active user's role from the database rather than trusting a role claim supplied in a JWT. Tests cover forged roles and customer-only access.
- **Sessions and tokens:** Access JWTs default to 15 minutes and are constrained to 1 minute through 1 hour. They include a session ID checked against active database state. Refresh tokens are random, stored as hashes, rotated transactionally, and single-use; reuse revokes the token family and session. Logout and password reset revoke sessions. Refresh cookies are HTTP-only and `SameSite=Lax`, and are marked `Secure` in production.
- **Password recovery:** Reset tokens are stored hashed, expire, and are single-use. Password reset revokes active sessions. Email delivery requires SMTP configuration.
- **Database migration:** OAuth identities, sessions, refresh tokens, and reset tokens are stored in additive tables. Existing GitHub IDs are migrated, existing password hashes and roles are preserved, and setup uses `IF NOT EXISTS`/conflict-safe inserts rather than deleting records.

## Verification results

Final checks on `feature/github-oauth`:

| Check | Result |
|---|---|
| `npm audit` | Passed; 0 vulnerabilities |
| `npm audit --omit=dev` | Passed; 0 vulnerabilities |
| `npm test` | Passed; 6 tests, 0 failures |
| `npm run lint` | Passed |
| `npm run build` | Passed with Vite `8.4.2` |
| Docker Compose configuration | Passed with temporary local-only values; no services were started |
| PostgreSQL schema setup | Passed; additive schema setup completed |
| API health | Passed; status `ok`, database connected |
| Frontend | Passed; local page returned HTTP `200` |
| Authentication integration coverage | Passed; OAuth state/linking, unauthorized access, role enforcement, legacy JWT rejection, token replay/concurrency, logout, and reset-token reuse/revocation |
| Secret tracking check | Passed; `.env` is ignored and not tracked, example secrets are blank, CI values are generated per run, test fixtures are runtime-random, and no known token/key patterns were found in tracked files |
| Browser checks | Passed for login, registration, password visibility, and reset-request UI on desktop and a 390x844 mobile viewport; no horizontal overflow was observed |

The integration run also logged the expected stock-conflict response from its overselling negative test; the test passed.

## Remaining configuration and live-test requirements

- **GitHub:** Local provider credentials are configured. The authorization redirect was verified, but a real provider callback was not: the sign-in page remained open, and the user selected “Skip live test.” Complete GitHub sign-in and consent in the browser to verify the provider callback end to end.
- **Google:** Credentials are not configured locally. The provider is intentionally disabled/hidden until its client ID and secret are configured.
- **Password recovery email:** SMTP is not configured. The UI is present, and the API explicitly returns `503` when email delivery is unavailable. Configure the SMTP host, port/security, sender, and credentials to test delivery.
- **CI:** The GitHub Actions workflow was not executed locally; `actionlint` is unavailable. Its database and test-signing values are generated from per-run GitHub context and contain no stored credentials.
- **Deployment:** Register exact provider callback URLs and use HTTPS in production. Pending OAuth state is held in process memory; multi-instance deployments need sticky routing or shared state storage. The Vite development server binds to network interfaces and should only be used on a trusted development network.
