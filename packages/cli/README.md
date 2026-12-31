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
npx @zentao-workbench/cli repack \
  --out ./dist/mirror \
  --vscode-feed-url https://updates.example.com/vscode/latest.json \
  --default-zentao-url https://zentao.example.com \
  --default-gateway-url https://gateway.example.com/v1 \
  --default-model-field route_name \
  --orca-update-base https://updates.example.com/orca/ \
  --build 42
```

This writes ready-to-upload outputs under `<out>/vscode/`, `<out>/orca/`, and `<out>/desktop/` (Paseo, DSH, OpenCode archives) with `distribution.json` injected and SHA-256 `latest.json` manifests generated. Pass `--only vscode|orca|desktop` to build a single target.

## License

MIT
