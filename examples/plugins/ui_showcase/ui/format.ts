// Panels can import their own files, and npm packages installed in the plugin's folder (see usage_charts).
export function formatTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}
