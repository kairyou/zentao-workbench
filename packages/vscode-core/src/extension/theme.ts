import * as vscode from "vscode";
import { type ThemeKindName, themeModeFor } from "../theme";

export { isDarkTheme, type ThemeKindName, themeModeFor } from "../theme";

export function themeKindFromColorTheme(theme: vscode.ColorTheme): ThemeKindName {
  switch (theme.kind) {
    case vscode.ColorThemeKind.Light:
      return "light";
    case vscode.ColorThemeKind.HighContrastLight:
      return "high-contrast-light";
    case vscode.ColorThemeKind.HighContrast:
      return "high-contrast";
    default:
      return "dark";
  }
}

export function themeClassFor(kind: ThemeKindName): string {
  return themeModeFor(kind) === "dark" ? "vscode-dark" : "vscode-light";
}
