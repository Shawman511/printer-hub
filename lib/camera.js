// Camera access for Home Assistant (and other viewers that can't sign in):
// with HA_CAMERA_TOKEN set, /api/ha/camera/<id>/stream and /snapshot accept
// ?token= instead of a session. The token opens those two routes and nothing
// else (server.js checks it only there).
//
// Streams come out as MJPEG (multipart/x-mixed-replace), which Home
// Assistant's MJPEG and Generic Camera integrations read. MJPEG cameras are
// passed through; FLV and RTSP cameras (such as the Kobra X's) are converted
// with FFmpeg, one FFmpeg per printer however many viewers there are.
const crypto = require('node:crypto');
const { spawn: nodeSpawn } = require('node:child_process');

const BOUNDARY = 'printerhubframe';
const MIN_TOKEN = 16;

// The camera token from the environment, or null when it's off or too short.
function cameraTokenFromEnv(env = process.env, log = console) {
  const token = String(env.HA_CAMERA_TOKEN || '').trim();
  if (!token) return null;
  if (token.length < MIN_TOKEN || /[^\w.~-]/.test(token)) {
    log.warn(`HA_CAMERA_TOKEN ignored: use at least ${MIN_TOKEN} letters, digits, "-", "_", "." or "~" (e.g. openssl rand -hex 24)`);
    return null;
  }
  return token;
}

// Compares in constant time, so the token can't be guessed a character at a time.
function tokenMatches(given, expected) {
  if (!expected || typeof given !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// Hides ?token= values in a URL before it's logged.
const redactToken = (u) => String(u).replace(/([?&]token=)[^&#]*/gi, '$1…');

// Whether a camera source has to be converted to MJPEG first.
function needsTranscode(source, state = {}) {
  if (!source?.url) return false;
  return state.camera === 'flv' || /^rtsps?:/i.test(source.url) || /\.flv(\?|$)|\/flv(\?|$)/i.test(source.url);
}

// Pulls complete JPEGs (SOI ff d8 … EOI ff d9) out of FFmpeg's image2pipe
// output. Inside a JPEG's image data ff is always followed by 00 or a restart
// marker, so ff d9 only ends a picture.
function splitJpegs(buf) {
  const frames = [];
  let pos = 0;
  for (;;) {
    const start = buf.indexOf(Buffer.from([0xff, 0xd8]), pos);
    // Keep a trailing ff: it may be the first half of the next picture's ff d8.
    if (start < 0) return { frames, rest: buf.length > pos && buf[buf.length - 1] === 0xff ? buf.subarray(buf.length - 1) : Buffer.alloc(0) };
    const end = buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
    if (end < 0) return { frames, rest: buf.subarray(start) };
    frames.push(buf.subarray(start, end + 2));
    pos = end + 2;
  }
}

const partHeader = (len) => `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${len}\r\n\r\n`;

class MjpegRelay {
  // opts: ffmpeg (binary), fps, spawn (for tests), log, restartMs, idleMs, maxClients
  constructor(opts = {}) {
    this.ffmpeg = opts.ffmpeg || process.env.FFMPEG || 'ffmpeg';
    this.fps = opts.fps || 5;
    this.spawn = opts.spawn || nodeSpawn;
    this.log = opts.log || console;
    this.restartMs = opts.restartMs ?? 3000;
    this.idleMs = opts.idleMs ?? 5000;
    this.maxClients = opts.maxClients || 8;
    this.feeds = new Map(); // printer id -> { child, clients, buf, last, timer, getSource }
  }

  args(source) {
    const headers = Object.entries(source.headers || {}).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    const input = /^rtsps?:/i.test(source.url)
      ? ['-rtsp_transport', 'tcp', '-timeout', '10000000']
      : ['-rw_timeout', '10000000', ...(headers ? ['-headers', headers] : [])];
    return ['-hide_banner', '-loglevel', 'error', ...input, '-i', source.url,
      '-an', '-vf', `fps=${this.fps}`, '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1'];
  }

  // The newest frame, if one arrived within maxAgeMs.
  latest(id, maxAgeMs = 3000) {
    const last = this.feeds.get(id)?.last;
    return last && Date.now() - last.at <= maxAgeMs ? last.data : null;
  }

  // Serves one viewer. getSource() is called each time FFmpeg (re)starts, so
  // printers that need waking (the Kobra X's startCapture) are asked again.
  serve(id, getSource, req, res) {
    let feed = this.feeds.get(id);
    if (!feed) { feed = { child: null, clients: new Set(), buf: Buffer.alloc(0), last: null, timer: null }; this.feeds.set(id, feed); }
    if (feed.clients.size >= this.maxClients) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      return res.end('Too many viewers for this camera');
    }
    feed.getSource = getSource;
    res.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`, 'Cache-Control': 'no-store', Connection: 'close' });
    feed.clients.add(res);
    if (feed.last && Date.now() - feed.last.at < 5000) this.write(res, feed.last.data);
    clearTimeout(feed.timer);
    feed.timer = null;
    if (!feed.child) this.startFeed(id, feed);
    const leave = () => {
      if (!feed.clients.delete(res)) return;
      if (!feed.clients.size) {
        clearTimeout(feed.timer);
        feed.timer = setTimeout(() => this.stopFeed(id), this.idleMs); // a quick reconnect keeps FFmpeg running
      }
    };
    req.on('close', leave);
    res.on('close', leave);
  }

  write(res, frame) {
    if (res.writableLength > 4 * 1024 * 1024) return; // a slow viewer skips frames rather than piling them up
    res.write(partHeader(frame.length));
    res.write(frame);
    res.write('\r\n');
  }

  startFeed(id, feed) {
    clearTimeout(feed.timer);
    feed.timer = null;
    let source = null;
    try { source = feed.getSource(); } catch { /* offline */ }
    if (!source) return this.retry(id, feed);
    let child;
    try {
      child = this.spawn(this.ffmpeg, this.args(source), { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this.log.warn(`Camera ${id}: ${err.message}`);
      return this.retry(id, feed);
    }
    feed.child = child;
    feed.buf = Buffer.alloc(0);
    let err = '';
    child.stderr?.on('data', (c) => { err = (err + c).slice(-1000); });
    child.stdout.on('data', (chunk) => {
      const { frames, rest } = splitJpegs(feed.buf.length ? Buffer.concat([feed.buf, chunk]) : chunk);
      feed.buf = rest.length > 8 * 1024 * 1024 ? Buffer.alloc(0) : Buffer.from(rest);
      for (const f of frames) {
        const data = Buffer.from(f);
        feed.last = { data, at: Date.now() };
        for (const res of feed.clients) this.write(res, data);
      }
    });
    child.on('error', (e) => {
      this.log.warn(`Camera ${id}: ${e.code === 'ENOENT' ? 'FFmpeg isn’t installed' : e.message}`);
    });
    child.on('close', (code) => {
      if (feed.child !== child) return;
      feed.child = null;
      if (feed.clients.size) {
        if (code && err.trim()) this.log.warn(`Camera ${id}: ${err.trim().split('\n').pop()}`);
        this.retry(id, feed);
      }
    });
  }

  retry(id, feed) {
    if (!feed.clients.size || feed.timer) return;
    feed.timer = setTimeout(() => { feed.timer = null; if (feed.clients.size && !feed.child) this.startFeed(id, feed); }, this.restartMs);
  }

  stopFeed(id) {
    const feed = this.feeds.get(id);
    if (!feed) return;
    clearTimeout(feed.timer);
    feed.timer = null;
    for (const res of feed.clients) res.end();
    feed.clients.clear();
    if (feed.child) { const c = feed.child; feed.child = null; c.kill('SIGKILL'); }
  }

  stopAll() { for (const id of [...this.feeds.keys()]) this.stopFeed(id); }
}

module.exports = { MjpegRelay, cameraTokenFromEnv, tokenMatches, redactToken, needsTranscode, splitJpegs, BOUNDARY };
