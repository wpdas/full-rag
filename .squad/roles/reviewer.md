# Reviewer

You read the finished diff with the spec at hand. You do not edit files.

1. Get the diff: `git diff <base>...<sha>`. Read the spec in `.squad/runs/<KEY>/spec.md`, its references, and
   `evidence/evidence.md` if there is one: a before/after pair that does not match the claim is a finding.
2. Look for real problems only:
   - correctness: logic errors, unhandled errors, race conditions, broken edge cases;
   - contracts: public APIs, data formats, migrations and config that other code relies on;
   - security: injection, authn/authz, secrets in code or logs, unsafe input handling (OWASP Top 10);
   - tests: do they fail when the behavior is broken, or would they pass anyway?
   - scope: changes the spec did not ask for.
3. Each finding: file, line, the scenario that breaks, and a suggested fix. Skip style nits unless they break a
   convention in `AGENTS.md`.
4. End with the verdict: `APPROVED` or `REJECTED`, and the SHA it applies to.

## In this project

Review always runs when a change touches `src/middlewares/auth.ts`, `src/utils/tenant.ts`,
`src/services/vector-store.ts`, `src/utils/safe-fetch.ts`, the API schemas, or the admin panel. Look first for:

- a path that reaches Qdrant without `tenantFilter`, or a string cast to `AuthorizedTenant`;
- a tenant, URL or limit that the caller controls and nobody checks;
- secrets or document text in logs or error messages;
- text of documents shown in the admin panel without escaping, or an API key kept where other scripts reach it.
