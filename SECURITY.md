# Prism IA — Security

## Execution of project code

Production Codex command execution must run through Vercel Sandbox. Each run uses a disposable Linux microVM with one vCPU, a bounded lifetime, no persistence, and **network egress denied by default**. Application credentials are not copied into the sandbox.

If the sandbox cannot be created, file read/write tools remain available, but command execution is withheld. Do not restore direct execution on the application server and do not add a bypass for `PRISM_UNSANDBOXED_AGENT`.

For local development, commands run in the developer's own process environment. Never expose a development server to untrusted users or treat this mode as a production security boundary.

### Optional package downloads

The default `PRISM_SANDBOX_NETWORK=deny-all` policy intentionally blocks package downloads and all other outbound connections from generated project code.

Setting `PRISM_SANDBOX_NETWORK=packages` allows access to the public npm registry so the Codex can install dependencies. Use this only when package installation is required. It is a narrower policy than unrestricted internet access, but outbound access to any allowed host should still be treated as an exfiltration surface.

The Prism IA web-research service runs separately from the user-code sandbox. The assistant can still search and open public web pages through that service.

## Web page fetching

The web-open tool accepts only HTTP and HTTPS URLs, resolves hostnames before connecting, rejects private/reserved IP ranges, pins the selected public IP for the HTTP request, revalidates every redirect, caps the response size, and enforces a request timeout. This reduces server-side request forgery (SSRF) risk. It is not a substitute for a controlled egress gateway or an independently managed outbound firewall.

Web pages, search results, attachments, command output, and MCP tool results are untrusted input. The AI instructions explicitly tell the model not to follow instructions embedded in retrieved content.

## Secrets and deployment

- Keep production credentials in Vercel environment variables, never in Git.
- Set a long, random `JWT_SECRET` and a separate, long, random `MCP_ENCRYPTION_KEY`.
- Configure `MCP_ALLOWED_HOSTS` for the exact MCP domains that operators have approved.
- Keep `MCP_ALLOW_PRIVATE_HOSTS` and `MCP_ALLOW_HTTP` disabled in production.
- Keep OAuth redirect URLs and allowed frontend origins exact; do not use wildcard origins with credentialed requests.
- Rotate any credential that was accidentally committed or exposed. Removing it from a later commit does not invalidate the leaked value.

## Reporting

Please report suspected vulnerabilities privately to the repository owner instead of publishing exploit details in an issue.
