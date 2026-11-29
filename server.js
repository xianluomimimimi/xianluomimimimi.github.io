/* 零依赖静态服务器：node server.js  →  http://localhost:5173 */
const http = require('http');
const fs = require('fs');
const path = require('path');

/* ROOT 可覆盖：调试发布产物时用 PORT=5174 ROOT=dist node server.js */
const ROOT = process.env.ROOT ? path.resolve(__dirname, process.env.ROOT) : __dirname;
const PORT = Number(process.env.PORT || 5173);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg'
};

const server = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch {
    res.writeHead(400);
    return res.end('Bad Request');
  }
  let filePath = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);

  // 防目录穿越
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    /* 支持 Range：线上（Netlify）本来就支持，离线模型是分块下的，
       本地不支持的话调试时走的是另一条分支，测了也白测。 */
    const range = /^bytes=(\d*)-(\d*)$/.exec((req.headers.range || '').trim());
    if (range) {
      let start = range[1] === '' ? null : Number(range[1]);
      let end = range[2] === '' ? null : Number(range[2]);
      if (start === null && end === null) {
        // 语法不认识，按整包返回
      } else {
        if (start === null) {
          start = Math.max(0, st.size - end);
          end = st.size - 1;
        } else if (end === null || end >= st.size) {
          end = st.size - 1;
        }
        if (start >= st.size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
          return res.end();
        }
        res.writeHead(206, {
          'Content-Type': type,
          'Cache-Control': 'no-cache',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Content-Length': end - start + 1
        });
        return fs.createReadStream(filePath, { start, end }).pipe(res);
      }
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      'Accept-Ranges': 'bytes',
      'Content-Length': st.size
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

// 端口被占用时自动往后找一个，省得手动改
function listen(port, tries = 0) {
  server.listen(port, () => {
    console.log(`ことば 已启动 →  http://localhost:${port}`);
    if (port !== PORT) console.log(`（${PORT} 被占用，换到了 ${port}）`);
  });
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && tries < 10) {
      console.log(`端口 ${port} 被占用，试试 ${port + 1}…`);
      listen(port + 1, tries + 1);
    } else {
      console.error('启动失败：', err.message);
      process.exit(1);
    }
  });
}

listen(PORT);
