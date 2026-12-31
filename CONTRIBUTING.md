# Contributing to ZenTao Workbench

Thank you for your interest in contributing to **ZenTao Workbench**!

## Development Setup

Requires **Node.js >= 24** and **pnpm >= 11**.

```bash
pnpm install
pnpm check       # Biome lint & format check
pnpm typecheck   # TypeScript typecheck across all packages/apps
pnpm test        # Vitest unit tests across all packages/apps
```

### Targeted Commands

```bash
# Run tests for a single package or app
pnpm --filter @zentao-workbench/client test
pnpm --filter @zentao-workbench/desktop test
pnpm --filter zentao-workbench test
pnpm --filter @zentao-workbench/vscode-webview test

# Build release artifacts
pnpm package:vscode
pnpm --filter @zentao-workbench/desktop release
```

For enterprise / private-network CI builds with custom self-update feeds, see [Self-Hosted Builds and Custom Update Feeds](docs/guides/self-hosted-updates.md).

## Coding & Safety Conventions

- **Formatting & Linting**: Run `pnpm fix` / `pnpm check` (Biome) before opening a PR.
- **ASCII Punctuation**: Use ASCII punctuation in code, comments, docs, commits, and UI text. In Chinese prose, add one space after `. , : ; ? !`.
- **Commit Messages**: Use [Conventional Commits](https://www.conventionalcommits.org/) scoped to the package or app (e.g., `fix(zentao-client): ...`, `feat(desktop): ...`).
- **Privacy & Security**:
  - Never commit credentials, tokens, private server URLs/IPs, or personal names in code, tests, fixtures, or screenshots.
  - Keep credentials in host SecretStorage / secure storage; never send secrets to Webviews or logs.
  - Lifecycle mutations (finish, resolve, close, assign) must always require explicit user confirmation.
- **Testing**: Add or extend Vitest tests for bug fixes, ZenTao protocol edge cases, and safety boundaries.

## Reporting ZenTao Compatibility Issues

ZenTao API responses vary significantly across versions (12 ~ 22, classic JSON vs REST v1/v2). When reporting an API or parsing issue, please use the **ZenTao Compatibility Report** issue template and include:

1. Your ZenTao version (e.g., `18.13`, `21.7`, `Biz / Max` edition if applicable).
2. The action that failed (login, list tasks/bugs/stories, open detail, comment, upload image, finish/resolve).
3. Sanitized output from `ZenTao Workbench - ZenTao API` (no passwords, cookies, or private URLs).
