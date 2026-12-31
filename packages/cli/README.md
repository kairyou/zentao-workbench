# @zentao-workbench/cli

One-command installer CLI for **ZenTao Workbench** plugins across VS Code and desktop AI coding agents (**Orca**, **Paseo**, **DSH**, **OpenCode**).

Prebuilt packages for all 5 clients are bundled directly inside the npm package (~5 MB total), so `npx @zentao-workbench/cli install <client>` works out of the box through any npm registry or mirror without downloading from GitHub. Pass `--version` or `--base-url` to download a specific release remotely.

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
- `--approve <code>`: Orca permission approval fingerprint (for `orca`, printed by Orca on first install).
- `--config <path>`: Explicit `opencode.json` / `opencode.jsonc` path (for `opencode`).
- `--editor <cmd>`: Editor CLI command for `vscode` (default: `code`; e.g., `cursor`, `windsurf`).
- `--dry-run`: Print resolved download URL, destination directory, and host command without modifying anything.

## Repackaging for Custom Feeds (`repack`)

Teams hosting a private HTTP(S) update server can repackage the bundled artifacts directly from npm without cloning or compiling the repository:

```bash
# VS Code extension -> dist/vscode/{zentao-workbench.vsix, latest.json}
npx @zentao-workbench/cli repack vscode \
  --out ./dist/vscode \
  --update-url https://updates.example.com/vscode/ \
  --build 42 \
  --zentao-url https://zentao.example.com \
  --gateway-url https://gateway.example.com/v1 \
  --model-field route_name

# One or more desktop clients (space- or comma-separated) + unified latest.json -> dist/desktop/
npx @zentao-workbench/cli repack orca paseo dsh opencode \
  --out ./dist/desktop \
  --update-url https://updates.example.com/desktop/ \
  --build 42
```

Pass `--id <publisher>.<name>` on `repack vscode` if you need to preserve an existing custom extension ID (automatically outputs `<name>.vsix`).

## License

MIT
