/**
 * The path the app is served under. Vite replaces `import.meta.env` only where the source spells it out, so do not
 * reach it through a variable. Node scripts run without it.
 */
export function assetBaseUrl(): string {
  return (import.meta as Partial<ImportMeta>).env?.BASE_URL ?? '/';
}
