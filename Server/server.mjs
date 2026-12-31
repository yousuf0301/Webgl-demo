import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRooms } from './rooms.mjs';

const types = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm', '.data': 'application/octet-stream',
};

export function createApp(buildDirectory, webOrigin = process.env.WEB_MULTIPLAYER_ORIGIN,
  apartmentUrl = process.env.APARTMENT_MODEL_URL) {
  const modelUrl = publicModelUrl(apartmentUrl);
  const rooms = createRooms(Date.now, modelUrl);
  const roomRoutes = new Map([
    ['/api/room/create', rooms.create],
    ['/api/room/join', rooms.join],
    ['/api/room/sync', rooms.sync],
    ['/api/room/voice', rooms.voice],
  ]);
  const root = resolve(buildDirectory);

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const roomAction = roomRoutes.get(url.pathname);
      const apartmentMetadata = url.pathname === '/api/room/apartment';
      if (webOrigin && (roomAction || apartmentMetadata || url.pathname === '/api/room/health')) {
        const allowedOrigins = webOrigin.split(',').map((o) => o.trim()).filter(Boolean);
        res.setHeader('Vary', 'Origin');
        if (req.headers.origin && allowedOrigins.includes(req.headers.origin)) {
          res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
          if (req.method === 'OPTIONS') {
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
            res.writeHead(204);
            return res.end();
          }
        }
      }
      if (apartmentMetadata && req.method === 'GET') {
        return json(res, 200, { apartmentUrl: modelUrl });
      }
      if (url.pathname === '/api/room/health' && req.method === 'GET') {
        res.setHeader('X-Room-Service', 'web-multiplayer-room-server');
        return json(res, 200, { ready: true });
      }
      if (roomAction) {
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return json(res, 405, { error: 'Use POST.' });
        }
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
          return json(res, 415, { error: 'Use application/json.' });
        }
        const chunks = [];
        let size = 0;
        const maxSize = roomAction === rooms.voice ? 64 * 1024 : 4096;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > maxSize) {
            res.setHeader('Connection', 'close');
            return json(res, 413, { error: 'Request is too large.' });
          }
          chunks.push(chunk);
        }
        let data;
        try {
          data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return json(res, 400, { error: 'Invalid JSON.' });
        }
        const result = roomAction(data);
        return json(res, result.status, result.body);
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return json(res, 405, { error: 'Use GET or HEAD.' });
      }
      const pathname = decodeURIComponent(url.pathname);
      const file = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
      const fromRoot = relative(root, file);
      if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
        return json(res, 404, { error: 'File not found.' });
      }
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) return json(res, 404, { error: 'File not found.' });
      const extension = extname(file);
      const encoding = { '.gz': 'gzip', '.br': 'br' }[extension];
      const type = types[encoding ? extname(file.slice(0, -extension.length)) : extension];
      res.setHeader('Content-Type', type ?? 'application/octet-stream');
      res.setHeader('Content-Length', info.size);
      if (encoding) res.setHeader('Content-Encoding', encoding);
      if (req.method === 'HEAD') return res.end();
      const stream = createReadStream(file);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        const status = error instanceof URIError ? 400 : 500;
        json(res, status, { error: status === 400 ? 'Invalid URL.' : 'Request failed.' });
      }
    }
  });
}

function publicModelUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    // The room can still be joined while storage is being configured.
  }
  return '';
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const buildDirectory = process.argv[2] ?? fileURLToPath(new URL('../Builds/Web/', import.meta.url));
  const port = Number(process.env.PORT ?? 8080);
  createApp(buildDirectory).listen(port, process.env.HOST, () => {
    console.log('Web Multiplayer listening on port %d, serving %s', port, resolve(buildDirectory));
  });
}
