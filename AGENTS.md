# pi-memory-honcho development

This repository contains the Pi Honcho memory extension. Keep the package source public-safe and focused on runtime behavior.

- Do not add credentials, user/device configuration, session data, private recovery material, or generated maintenance state to the repository.
- Preserve the extension's isolation, project identity, credential-sanitization, outbox, retry/recovery, and explicit-write-confirmation contracts when changing code.
- Run `npm test`, `npm run typecheck`, and `npm pack --dry-run --ignore-scripts` before a release.
- Keep the published file allowlist in `package.json` explicit and review workflow changes as release changes.
- Publish through the repository workflow; do not run `npm publish` locally.
