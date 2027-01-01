// Small helpers of the JSON API.

export class HttpError extends Error {
  constructor(status, code, msg, extra) { super(msg || code); this.status = status; this.code = code; this.extra = extra; }
}
export const fail = (status, code, msg, extra) => { throw new HttpError(status, code, msg, extra); };

export function sendJson(res, status, obj, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(JSON.stringify(obj));
}

export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
      else { chunks.length = 0; }        // read to the end, so that the answer arrives
    });
    req.on('end', () => {
      if (size > limit) return reject(new HttpError(413, 'too_large', 'too much data'));
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch { reject(new HttpError(400, 'bad_request', 'the body must be a JSON object')); }
    });
    req.on('error', reject);
  });
}
