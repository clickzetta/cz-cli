# Login and Authentication

`auth` manages login sessions; `profile` manages connection contexts such as instance, workspace, and service.

## Current Behavior

- `cz-cli login` uses browser OAuth by default; `cz-cli auth login <name>` creates or refreshes a named session. Explicit credentials and password logins reuse the configuration flow, while PATs act directly as connection credentials.
- The browser flow uses PKCE S256 and a single-use `state`, listening on a dynamic loopback port. The OAuth client is `official-cli` with scope `profile offline_access`, and identity metadata is fetched from userinfo.
- Both OAuth login commands print the full authorization URL for manual sign-in and attempt to open the default browser.
- OAuth, interactive setup, `profile login-url --open`, and the TUI billing notice share the same browser launcher. It passes the full URL as one argument without starting a shell. It uses `rundll32.exe url.dll,FileProtocolHandler` on Windows, `open` on macOS, and `xdg-open` on Linux. [Browser launcher](../../packages/cz-cli/src/util/browser.ts)
- SDK OAuth token and userinfo requests target `/clickzetta-hornhub/oauth2/`. Plain PAT and password logins do not attach `oauthLoginParam` by default; the SDK only attaches it when OAuth upgrade is explicitly requested.
- `[oauth.<name>]` in `profiles.toml` stores the shared session credential, and multiple profiles reference it via `oauth = "<name>"`. Connection instances belong to individual profiles rather than the shared token section.
- Expired or 401-rejected tokens prefer refresh-token rotation and persist the rotated successor; refresh requests always target the token's recorded `issuer` rather than switching to the profile's regional `service`.
- Cross-process OAuth refreshes serialize through `TokenStore.withLock` (`profiles.toml.oauth-<id>.lock` directory with a heartbeat-renewed `<token>.lease`) and reload the latest persisted token inside the lock before calling `/oauth2/token`, avoiding duplicate submissions of single-use refresh tokens. If the profile directory is unwritable, acquisition fails with `OAUTH_PERSIST_FAILED` before sending the refresh token so the stored grant is not burned; if an unlocked external caller just consumed the previous refresh token and triggered `invalid_grant`, acquisition performs a short bounded re-read and adopts a valid peer successor before reporting `SESSION_EXPIRED`.
- `auth status` and `auth list` distinguish short-lived `access_token` expiry from OAuth session expiry: whenever a session still holds a non-empty `refresh_token`, `expired` is `false` because the SDK renews the token on the next command. `auth status` additionally surfaces `access_token_expired` and `renewable`, and reports `logged_in: false` when `auth logout <name> --keep-profiles` has removed `[oauth.<name>]`. An in-flight refresh started before `auth logout` will not recreate a removed `[oauth.<name>]` section.

## Maintenance Invariants

- Attach the OAuth token store only to OAuth identities; never synthesize OAuth sections for plain PAT or password logins, and isolate in-memory caches by credential identity.
- Route every `profiles.toml` write (OAuth refresh persistence, `auth logout`, `profile` create/update/delete/use, `workspace use`, `setup` profile saves, and legacy migrations) through the cross-process locked atomic read-modify-write seam (`mutateProfilesFile` / `makeProfileTokenStore.save` under `profiles.toml.lock`). Never overwrite `profiles.toml` from an unlocked snapshot, and ensure lockfiles are removed on release.
- A refresh failure on a single profile must not delete a shared session. The shared token store's `clear()` is intentionally a no-op; explicit `auth logout` and last-reference `profile delete` govern token removal.
- Dead refresh tokens on pure OAuth sessions must prompt re-login (`SESSION_EXPIRED`), while transient network or 5xx errors preserve the original error. Only configs carrying a PAT or username/password may fall back to a fresh credential login.
- Authorization codes, PKCE verifiers, access tokens, and refresh tokens must never appear in logs or error messages.

## Implementation and Verification Entrypoints

- [CLI login](../../packages/cz-cli/src/commands/login.ts), [browser OAuth](../../packages/cz-cli/src/commands/login-browser.ts), [session commands](../../packages/cz-cli/src/commands/auth.ts), [browser OAuth tests](../../packages/cz-cli/test/login-browser.test.ts).
- [Shared profile store](../../packages/cz-cli/src/connection/profile-store.ts), [cross-process file lock](../../packages/cz-cli/src/connection/file-lock.ts), [credential selection](../../packages/cz-cli/src/connection/config.ts), [SDK token refresh](../../packages/clickzetta-sdk/src/auth/token.ts).
- [OAuth constants](../../packages/clickzetta-sdk/src/auth/oauth-constants.ts), [PKCE parameter tests](../../packages/clickzetta-sdk/test/oauth-login-param.test.ts), [login opt-in tests](../../packages/clickzetta-sdk/test/login-oauth.test.ts).
- [Multi-process refresh & lock tests](../../packages/cz-cli/test/oauth-file-refresh.test.ts), [auth status/override tests](../../packages/cz-cli/test/auth-profile-override.test.ts), [auth list format tests](../../packages/cz-cli/test/auth-list-format.test.ts), [shared session hygiene](../../packages/cz-cli/test/oauth-section-hygiene.test.ts), [SDK refresh tests](../../packages/clickzetta-sdk/test/token-refresh.test.ts), [token isolation tests](../../packages/clickzetta-sdk/test/token-isolation.test.ts).
