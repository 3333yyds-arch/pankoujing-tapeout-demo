import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {extname, join, normalize} from 'node:path';
import {fileURLToPath} from 'node:url';
import {SnapshotService} from './src/service.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url)); const STATIC = join(ROOT, 'static');
const service = new SnapshotService(ROOT);
const types = {'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json; charset=utf-8'};

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/api/snapshot') {
    try {
      const payload = JSON.stringify(await service.snapshot(url.searchParams.get('mode') || 'simulation', url.searchParams.get('refresh') === '1'));
      response.writeHead(200, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'}); response.end(payload);
    } catch (error) { response.writeHead(400, {'content-type':'application/json; charset=utf-8'}); response.end(JSON.stringify({error:error.message})); }
    return;
  }
  const requested = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const path = normalize(join(STATIC, requested));
  if (!path.startsWith(STATIC)) { response.writeHead(403); response.end('Forbidden'); return; }
  try { const body = await readFile(path); response.writeHead(200, {'content-type':types[extname(path)] || 'application/octet-stream'}); response.end(body); }
  catch { response.writeHead(404); response.end('Not found'); }
});

const port = Number(process.env.PORT || 5057);
server.listen(port, '127.0.0.1', () => console.log(`盘口镜 V0.3：http://127.0.0.1:${port}`));
