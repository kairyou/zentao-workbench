# ZenTao Workbench

Keep VS Code integration in `apps/vscode/` and desktop coding-agent integration in `apps/desktop/`. Both share UI and services in `packages/zentao-workbench/` and API adapters in `packages/zentao-client/`.

- Use pnpm and `workspace:*` for internal dependencies.
- Use Conventional Commits scoped to the app or package.
- Use ASCII punctuation in code, comments, docs, commits and UI text. In Chinese prose, add one space after `. , : ; ? !`.

## Safety and architecture

- Use `tdesign-react` for Webview controls and SCSS for styles. No second UI library. Render server HTML as sanitized text.
- Keep networking and secrets in the Extension Host or desktop worker, never in Webviews. Normalize ZenTao responses in `packages/zentao-client` before sending data to the UI.
- Require explicit confirmation for lifecycle changes. Polling, reminders, opening and copying must never finish, resolve or close items.
- Never put credentials, intranet IPs or personal names in settings, logs, fixtures, tests, source control or packaged artifacts.
- Keep ZenTao handoff tool-neutral. Use `bug#<id>` or `task#<id>` references.

## Validation

- App changes: run the affected app's `test` and `typecheck`, then `pnpm check`.
- Shared changes (`packages/*`, root manifest, lockfile, TypeScript or Biome config): run workspace `pnpm typecheck`, `pnpm test`, and `pnpm check`.
- Before publishing npm packages (`@zentao-workbench/client`, `@zentao-workbench/reminder-core`, `@zentao-workbench/cli`, `@zentao-workbench/mcp`), run `pnpm build` and verify `dist/` outputs.
