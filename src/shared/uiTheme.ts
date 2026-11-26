/** Existing saved values stay valid; Vampire is an explicit opt-in, not part of the day/night cycle. */
export type UiTheme = 'darcula' | 'dark' | 'light' | 'vampire';
export const THEME_STORAGE_KEY = 'paircoach:theme';
export function parseUiTheme(saved: string | null): UiTheme {
  return saved === 'light' || saved === 'dark' || saved === 'vampire' ? saved : 'darcula';
}
export function nextDayNightTheme(theme: UiTheme): UiTheme {
  return theme === 'darcula' ? 'dark' : theme === 'dark' ? 'light' : theme === 'light' ? 'darcula' : 'dark';
}
export function monacoThemeName(theme: UiTheme): string {
  return theme === 'vampire' ? 'paircoach-vampire' : theme === 'darcula' ? 'paircoach-darcula' : 'paircoach-solarized-' + theme;
}
export function uiThemeLabel(theme: UiTheme): string {
  return theme === 'vampire' ? 'Vampire' : theme === 'darcula' ? 'Darcula' : theme === 'dark' ? 'Solarized Dark' : 'Solarized Light';
}
