/**
 * The one Content-Security-Policy for plugin panel pages. The packaged app sends it with the
 * page; in development the page comes from Vite, and the panel session adds it to Vite's
 * response. There is no second policy in the HTML, so nothing silently narrows this one.
 *
 * Panels get the web platform (WebAssembly, workers made from bundled code, WebGL and WebGPU,
 * media, IndexedDB) and nothing that leaves the machine: connect-src reaches only the panel's
 * own files and the data:/blob: URLs its bundle makes. The session's request filter enforces
 * the same thing for every request.
 */
export function panelCsp(dev: boolean): string {
  const bundles = dev ? ' llamarun-plugin:' : ''
  // In development Vite puts React Refresh's preamble inline in the page, and the page doesn't
  // start without it. That gives a panel nothing: its bundle already runs as script in the page.
  const inline = dev ? " 'unsafe-inline'" : ''
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval'${inline}${bundles}`,
    "worker-src 'self' blob:",
    `style-src 'self' 'unsafe-inline'${bundles}`,
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    `connect-src 'self' data: blob:${dev ? ' ws://localhost:*' : ''}`,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'"
  ].join('; ')
}
