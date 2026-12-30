---
root: false
targets:
  - "*"
globs:
  - "entrypoints/**/*"
  - "modules/**/*"
  - "scripts/**/*"
  - "tests/**/*"
  - ".github/workflows/**/*"
  - "package.json"
  - "go.mod"
  - "wxt.config.ts"
description: Rules for withstanding malicious input and operations
---

# Security

This extension runs a content script inside AWS Management Console pages.
Users hold privileged sessions on those pages.
CI jobs here also run with write-capable tokens.
When implementing or reviewing, check that the change withstands malicious input and operations.
Working correctly is not enough.

- Treat page DOM content as untrusted, including `<meta name="awsc-session-data">`.
  Treat runtime messages and storage data as untrusted too.
  Synced storage can be written from any of the user's devices.
- Validate every storage read and message payload with Zod before use.
  Fail safely on invalid data.
  Apply only values in the expected format to styles (e.g. colors as hex strings).
- Never insert untrusted strings as HTML (`innerHTML`, `insertAdjacentHTML`, `dangerouslySetInnerHTML`).
  Build DOM with `textContent` and element APIs instead.
- Never use `eval`, `new Function`, or remotely loaded code.
- Keep manifest `permissions` and content script `matches` to the minimum.
  `file://` matches must stay dev-only.
- Do not leak console data to logs, external services, or error messages.
  This includes session ARNs and account IDs.
- In GitHub Actions workflows and scripts, keep values from outside inside their string or code:
  - In shell, always double-quote variables, and never use `eval` or build commands from strings.
  - In jobs with write permissions, keep least-privilege `permissions`.
    Do not allow dependency lifecycle scripts to run there (do not add `trustedDependencies`).
- Avoid dependency versions that were published only very recently.
- When fixing a security issue, always write tests that confirm the issue no longer reproduces.
  - Use the inputs an attacker would use, and confirm the fixed code skips or rejects them safely.
    For example, crafted session data in the page or invalid color settings in storage.
  - Confirm the tests fail against the code before the fix, so they actually detect the issue.
