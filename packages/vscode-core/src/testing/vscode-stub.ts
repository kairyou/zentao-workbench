/** Minimal vscode-module stub for unit tests of extension-side helpers. */

export class Uri {
  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri(`${base.toString().replace(/\/$/, "")}/${parts.join("/")}`);
  }
  constructor(readonly fsPath: string) {}
  toString(): string {
    return this.fsPath;
  }
}

export const ColorThemeKind = {
  Light: 1,
  Dark: 2,
  HighContrast: 3,
  HighContrastLight: 4,
} as const;

export const window = {
  activeColorTheme: { kind: ColorThemeKind.Dark },
  onDidChangeActiveColorTheme: () => ({ dispose: () => {} }),
};
