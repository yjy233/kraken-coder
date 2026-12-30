// @ts-check

/**
 * Classify before assigning any src. Local references are never browser URLs:
 * only the host may read them, after its workspace and file-type checks.
 * @param {unknown} raw
 * @param {boolean} [markdown] Markdown parsers encode spaces and non-ASCII characters.
 * @returns {{kind:'local',path:string}|{kind:'remote',url:string,host:string}|{kind:'inline',url:string}|undefined}
 */
export function classifyImage(raw, markdown = false) {
  if (typeof raw !== 'string' || !raw) return;
  if (/^data:/i.test(raw)) {
    if (raw.length <= 14_000_000 && /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,[a-z0-9+/]+={0,2}$/i.test(raw)) {
      return { kind: 'inline', url: raw };
    }
    return;
  }
  if (raw.length > 12_288 || /[\p{Cc}\p{Cf}\\]/u.test(raw) || raw.trim() !== raw) return;
  if (/^https:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.username || url.password || !url.hostname) return;
      return { kind: 'remote', url: url.href, host: url.host };
    } catch { return; }
  }
  if (raw.startsWith('file:///')) return { kind: 'local', path: raw };
  let path = raw;
  if (markdown) {
    try { path = decodeURIComponent(path); } catch { return; }
  }
  if (path.length > 4096 || path.startsWith('//') || /[\p{Cc}\p{Cf}\\]/u.test(path) ||
    /^[a-z][a-z0-9+.-]*:/i.test(path) || path.split('/').includes('..')) return;
  return { kind: 'local', path };
}
