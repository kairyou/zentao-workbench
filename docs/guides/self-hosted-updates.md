# Self-Hosted Builds and Custom Update Feeds

For enterprise or private-network deployments that build from source in CI (such as GitLab CI or Jenkins), both the **VS Code extension** and the **Orca desktop plugin** support build-time custom update feeds. Public Marketplace / GitHub Release builds leave these variables unset so no custom update checker runs.

## VS Code Extension (`apps/vscode`)

Set build-time environment variables before running `pnpm package:vscode`:

| Variable | Required | Description |
| --- | --- | --- |
| `DEV_TOOLKIT_UPDATE_MANIFEST_URL` | Yes (for updates) | Full HTTP(S) URL to the hosted `latest.json` manifest (e.g. `https://updates.example.com/vscode/latest.json`). |
| `DEV_TOOLKIT_DEFAULT_ZENTAO_URL` | No | Pre-fills the default ZenTao URL in the connection form. |
| `DEV_TOOLKIT_DEFAULT_GATEWAY_URL` | No | Pre-fills the default AI commit message gateway URL in extension settings. |
| `DEV_TOOLKIT_DEFAULT_MODEL_FIELD` | No | Pre-fills the default model list field name in extension settings. |

```bash
DEV_TOOLKIT_UPDATE_MANIFEST_URL="https://updates.example.com/vscode/latest.json" \
pnpm package:vscode
```

Outputs in `apps/vscode/dist/`:
- `zentao-workbench.vsix`
- `latest.json` (contains `version`, `engines.vscode`, relative package path, and SHA-256 digest)

Upload `zentao-workbench.vsix` first (atomic swap), then `latest.json`, into the same directory served at `https://updates.example.com/vscode/`. Installed extensions will check hourly and expose a manual upgrade action in the ZenTao status bar hover and Command Palette.

## Orca Desktop Plugin (`apps/desktop`)

Set build-time environment variables before running `pnpm --filter @zentao-workbench/desktop release`:

| Variable | Required | Description |
| --- | --- | --- |
| `ZENTAO_WORKBENCH_UPDATE_BASE` | Yes (for updates) | Base HTTP(S) directory URL ending with `/` (e.g. `https://updates.example.com/orca/`). |
| `BUILD_NUMBER` | Yes (when feed is set) | Monotonically increasing positive integer (replaces the patch segment of `orca-plugin.json` version). |

```bash
ZENTAO_WORKBENCH_UPDATE_BASE="https://updates.example.com/orca/" \
BUILD_NUMBER=42 \
pnpm --filter @zentao-workbench/desktop release
```

Outputs in `apps/desktop/dist/release/`:
- `zentao-workbench-orca-build-42.tar.gz` (versioned archive referenced by `latest.json`)
- `zentao-workbench-orca.tar.gz` (latest archive for initial installs)
- `latest.json` (contains `schemaVersion`, `build`, `archive`, and SHA-256 digest)

Upload the versioned `.tar.gz` archive first, then `latest.json`, to the directory served at `ZENTAO_WORKBENCH_UPDATE_BASE`. The Orca plugin checks every 30 minutes, shows an in-panel upgrade banner when a higher build is published, verifies SHA-256 before installing, and rolls back automatically on failure.

## CLI Offline / Mirror Installs (`@zentao-workbench/cli`)

If you host all release archives on an internal HTTP(S) mirror, users can also install or update any client directly via:

```bash
npx @zentao-workbench/cli install orca --base-url https://updates.example.com/releases
npx @zentao-workbench/cli install vscode --base-url https://updates.example.com/releases
```
