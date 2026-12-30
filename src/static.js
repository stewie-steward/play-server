import fs from 'node:fs';
import path from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.wasm': 'application/wasm', '.pck': 'application/octet-stream',
};

const SEC = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
};

/** Serve `rel` (url path inside the game) from `root`. Returns true if handled. */
export function serveFile(req, res, root, rel) {
  let p;
  try { p = decodeURIComponent(rel); } catch { return notFound(res); }
  if (p.includes('\0') || p.includes('\\')) return notFound(res);
  const parts = p.split('/').filter(Boolean);
  // no dotfiles (.git, .env, ...), no traversal
  if (parts.some((s) => s.startsWith('.') || s === '..' || s === 'node_modules')) return notFound(res);
  let file = path.join(root, ...parts);
  if (file !== root && !file.startsWith(root + path.sep)) return notFound(res);
  let st;
  try { st = fs.statSync(file); } catch { return notFound(res); }
  if (st.isDirectory()) { file = path.join(file, 'index.html'); try { st = fs.statSync(file); } catch { return notFound(res); } }
  const type = MIME[path.extname(file).toLowerCase()];
  if (!type) return notFound(res);
  let etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  // big files of a fetched game have a compressed copy next to them (games.js, compress)
  let gz = null;
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { try { gz = fs.statSync(file + '.gz'); } catch {} }
  if (gz) { file += '.gz'; st = gz; etag = etag.replace(/"$/, '-gz"'); }
  const headers = { ...SEC, 'content-type': type, etag, 'cache-control': 'no-cache', 'last-modified': st.mtime.toUTCString() };
  if (gz) { headers['content-encoding'] = 'gzip'; headers.vary = 'accept-encoding'; }
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return true; }
  res.writeHead(200, { ...headers, 'content-length': st.size });
  if (req.method === 'HEAD') { res.end(); return true; }
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  return true;
}

export function notFound(res) {
  res.writeHead(404, { ...SEC, 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
  return true;
}
