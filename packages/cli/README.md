# @zentao-workbench/cli

One-command installer CLI for **ZenTao Workbench** plugins across VS Code and desktop AI coding agents (**Orca**, **Paseo**, **DSH**, **OpenCode**).

## Usage

```bash
npx @zentao-workbench/cli install orca
npx @zentao-workbench/cli install paseo
npx @zentao-workbench/cli install dsh --profile desktop
npx @zentao-workbench/cli install opencode
npx @zentao-workbench/cli install vscode
```

### Options

- `--version <vX.Y.Z>`: Install a specific release tag (default: `latest`).
- `--from <path>`: Install from a local `.tar.gz` or `.vsix` archive without network access.
- `--base-url <url>`: Custom release download base URL (for mirrors).
- `--dir <path>`: Custom destination directory for desktop plugins (default: `~/.zentao-workbench/plugins/<client>`).
- `--profile <name>`: DSH profile name (for `dsh`).
- `--config <path>`: Explicit `opencode.json` / `opencode.jsonc` path (for `opencode`).
- `--editor <cmd>`: Editor CLI command for `vscode` (default: `code`; e.g., `cursor`, `windsurf`).
- `--dry-run`: Print resolved download URL, destination directory, and host command without modifying anything.

## License

MIT
