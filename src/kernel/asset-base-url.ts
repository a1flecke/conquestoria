/** The path the app is served under. Vite fills it in; Node scripts run without Vite's `env`. */
export function assetBaseUrl(): string {
  const meta: { readonly env?: { readonly BASE_URL?: string } } = import.meta;
  return meta.env?.BASE_URL ?? '/';
}
