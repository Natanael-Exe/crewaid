# MCP OAuth redirect parity

**No-go** for `@tanstack/ai-mcp` 1.5.0 on 2026-12-17. Seven checks passed and six failed. Keep Crewaid's OAuth flow. The helpers alone accepted a forged state, omitted state at authorization, accepted three invalid discovery or registration responses and rediscovered metadata at refresh.

The opt-in test runs `createMCPClientWithOAuthRedirect` and `finishMCPOAuthRedirect` against the same loopback authorization and resource server as the production flow tests. A guarded fetch checks the simulated DNS answers before routing the two public test hosts to the stub. The token store is in memory. Each row tests a requirement Crewaid enforces.

| Requirement | Result | Observation |
| --- | --- | --- |
| Reject a mismatched protected resource | Pass | Error identified the resource mismatch. |
| Reject an unexpected issuer | Pass | Error identified the issuer mismatch. |
| Require support for S256 | Pass | Rejected a server offering only plain PKCE. |
| Reject HTTP endpoints in discovered metadata | Fail | Returned a consent URL with a plaintext token endpoint in metadata. The test stops before token transport. |
| Reject a secret returned for a public client | Fail | Continued to consent with the unsolicited secret. |
| Reject a substituted registration callback | Fail | Continued to consent after the redirect URI changed. |
| Send PKCE, state and the resource | Fail | S256 matched the stored verifier and the resource was present. State was absent. |
| Reject forged callback state before exchange | Fail | Exchanged the code and stored tokens with forged state. |
| Reject a missing access token | Pass | Validation failed on `access_token` and no tokens were saved. |
| Persist a rotated refresh token | Pass | Reconnected with a new access token and stored the replacement refresh token. |
| Refresh using stored endpoints | Fail | Repeated protected resource and authorization server discovery. |
| Use operator credentials without registering | Pass | Seeded the pending client's registration from `operatorClientOf`. The configured ID went to consent and the token request used HTTP Basic. This checks credentials only. |
| Block a private address through discovery | Pass | Crewaid's guard blocked the registration host resolving to loopback before transport. |

Run from the repository root after an SDK upgrade. The command exits nonzero while any requirement fails. The normal suite skips this comparison and runs Crewaid's own OAuth checks.

```sh
RUN_MCP_OAUTH_PARITY=1 pnpm --dir apps/orchestrator exec vitest run --no-file-parallelism test/mcp-oauth-parity.integration.test.ts --reporter=verbose
```
