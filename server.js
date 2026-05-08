const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const ffmpeg = require('fluent-ffmpeg');

const app = express();
const server = http.createServer(app);
const io = require('socket.io')(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── FFmpeg path ───────────────────────────────────────────────────────────────
try { const s = require('ffmpeg-static'); if (s) ffmpeg.setFfmpegPath(s); } catch (_) {}

// ─── State ────────────────────────────────────────────────────────────────────
let state = {
  client: null, player: null, mediaSession: null,
  currentFile: null, currentSrt: null,
  status: 'idle', position: 0, duration: 0, volume: 1.0,
  transcoding: false, transcodingProgress: 0, activeTranscode: null,
};

// ─── Detectar IP local ────────────────────────────────────────────────────────
// Prioriza interfaces que NO sean 169.x (APIPA) ni loopback
function getLocalIP() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family !== 'IPv4' || net.internal) continue;
      if (net.address.startsWith('169.254.')) continue; // APIPA, inútil
      candidates.push({ address: net.address, name });
    }
  }
  // Preferir interfaces Wi-Fi sobre otras
  const wifi = candidates.find(c => /wi.?fi|wlan|wireless/i.test(c.name));
  if (wifi) return wifi.address;
  return candidates[0]?.address || '127.0.0.1';
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function srtToVTT(content) {
  return 'WEBVTT\n\n' + content.replace(/\r\n/g, '\n').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
}

function needsTranscode(filename) {
  return ['.mkv', '.avi', '.mov'].includes(path.extname(filename).toLowerCase());
}

function timemarkToSec(t) {
  if (!t) return 0;
  const p = t.split(':').map(parseFloat);
  return p[0] * 3600 + p[1] * 60 + p[2];
}

function serveWithRanges(filePath, contentType, req, res) {
  if (!fs.existsSync(filePath)) { console.log('[Serve] 404:', filePath); return res.status(404).send('Not found'); }
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;

  console.log(`[Serve] ${req.method} ${req.path} | ${(fileSize/1e6).toFixed(0)}MB | range: ${range || 'none'} | UA: ${(req.headers['user-agent']||'').slice(0,40)}`);

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}


// ─── Token registry: URLs sin caracteres especiales ──────────────────────────
const fileTokens = new Map(); // token -> { filePath, contentType, isSrt }
let tokenCounter = 1;

function registerFileToken(filePath, contentType, isSrt = false) {
  // Reuse existing token for same file
  for (const [tok, info] of fileTokens) {
    if (info.filePath === filePath) return tok;
  }
  const token = String(tokenCounter++);
  fileTokens.set(token, { filePath, contentType, isSrt });
  return token;
}

// Serve by token - no special chars in URL
app.head('/t/:token', (req, res) => {
  const info = fileTokens.get(req.params.token);
  if (!info) return res.status(404).end();
  const stat = fs.statSync(info.filePath);
  res.writeHead(200, {
    'Content-Type': info.contentType,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
  });
  res.end();
});

app.get('/t/:token', (req, res) => {
  const info = fileTokens.get(req.params.token);
  if (!info) return res.status(404).send('Token not found');
  if (info.isSrt) {
    const content = require('fs').readFileSync(info.filePath, 'utf8');
    res.setHeader('Content-Type', 'text/vtt');
    res.setHeader('Access-Control-Allow-Origin', '*');
    return res.send(srtToVTT(content));
  }
  serveWithRanges(info.filePath, info.contentType, req, res);
});

const MEDIA_DIR = path.join(__dirname, 'media');
const CACHE_DIR = path.join(__dirname, 'cache');
[MEDIA_DIR, CACHE_DIR].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d); });

// ─── Rutas de media ───────────────────────────────────────────────────────────
app.get('/media/:filename', (req, res) => {
  const filePath = path.join(MEDIA_DIR, decodeURIComponent(req.params.filename));
  const ext = path.extname(filePath).toLowerCase();
  const ct = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm' }[ext] || 'video/mp4';
  serveWithRanges(filePath, ct, req, res);
});

app.get('/cache/:filename', (req, res) => {
  const filePath = path.join(CACHE_DIR, decodeURIComponent(req.params.filename));
  serveWithRanges(filePath, 'video/mp4', req, res);
});

app.get('/subtitles/:filename', (req, res) => {
  const filePath = path.join(MEDIA_DIR, decodeURIComponent(req.params.filename));
  if (!fs.existsSync(filePath)) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'text/vtt');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.send(srtToVTT(fs.readFileSync(filePath, 'utf8')));
});

// ─── FFmpeg helpers ───────────────────────────────────────────────────────────
function checkFFmpeg() {
  return new Promise(resolve => ffmpeg.getAvailableFormats(err => resolve(!err)));
}

function probeFile(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, meta) => err ? reject(err) : resolve(meta));
  });
}

// ─── API: probe ───────────────────────────────────────────────────────────────
app.get('/api/probe/:filename', async (req, res) => {
  const filePath = path.join(MEDIA_DIR, decodeURIComponent(req.params.filename));
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Not found' });
  try {
    const meta = await probeFile(filePath);
    const streams = meta.streams || [];
    res.json({
      duration: parseFloat(meta.format?.duration || 0),
      needsTranscode: needsTranscode(req.params.filename),
      videoCodec: streams.find(s => s.codec_type === 'video')?.codec_name,
      subtitleTracks: streams.filter(s => s.codec_type === 'subtitle').map(s => ({
        index: s.index,
        codec: s.codec_name,
        language: s.tags?.language || 'und',
        title: s.tags?.title || `Subtítulo ${s.index}`,
      })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message, ffmpegMissing: true });
  }
});

// ─── API: extraer sub embebido → VTT ─────────────────────────────────────────
app.get('/api/extract-sub/:filename/:trackIndex', async (req, res) => {
  const filePath = path.join(MEDIA_DIR, decodeURIComponent(req.params.filename));
  const trackIndex = parseInt(req.params.trackIndex);
  if (!fs.existsSync(filePath)) return res.status(404).send('Not found');

  const cachePath = path.join(CACHE_DIR, `${req.params.filename}_sub${trackIndex}.vtt`);
  if (fs.existsSync(cachePath)) {
    res.setHeader('Content-Type', 'text/vtt');
    res.setHeader('Access-Control-Allow-Origin', '*');
    return fs.createReadStream(cachePath).pipe(res);
  }

  try {
    await new Promise((resolve, reject) => {
      ffmpeg(filePath)
        .outputOptions([`-map 0:${trackIndex}`, '-f webvtt'])
        .output(cachePath)
        .on('end', resolve)
        .on('error', reject)
        .run();
    });
    res.setHeader('Content-Type', 'text/vtt');
    res.setHeader('Access-Control-Allow-Origin', '*');
    fs.createReadStream(cachePath).pipe(res);
  } catch (e) {
    console.error('Error extrayendo sub:', e.message);
    res.status(500).send('Error');
  }
});

// ─── API: archivos ────────────────────────────────────────────────────────────
app.get('/api/files', (req, res) => {
  const files = fs.readdirSync(MEDIA_DIR)
    .filter(f => !f.startsWith('.'))
    .map(f => ({ name: f, size: fs.statSync(path.join(MEDIA_DIR, f)).size, ext: path.extname(f).toLowerCase() }));
  res.json(files);
});


// ─── Detectar encoder GPU disponible ─────────────────────────────────────────
let _gpuEncoderCache = undefined; // null = tested, none found

async function detectGpuEncoder() {
  if (_gpuEncoderCache !== undefined) return _gpuEncoderCache;
  const candidates = ['h264_nvenc', 'h264_qsv', 'h264_amf'];
  const { execFile } = require('child_process');
  const ffmpegPath = ffmpeg.getFfmpegPath ? ffmpeg.getFfmpegPath() : 'ffmpeg';

  for (const enc of candidates) {
    const found = await new Promise(resolve => {
      execFile(ffmpegPath, [
        '-f', 'lavfi', '-i', 'nullsrc=s=64x64:d=1',
        '-c:v', enc, '-f', 'null', '-'
      ], { timeout: 8000 }, (err) => resolve(!err));
    });
    if (found) {
      console.log(`[GPU] Encoder disponible: ${enc}`);
      _gpuEncoderCache = enc;
      return enc;
    }
  }
  console.log('[GPU] Sin encoder GPU, se usara CPU');
  _gpuEncoderCache = null;
  return null;
}

// ─── API: preparar MKV ────────────────────────────────────────────────────────
app.post('/api/prepare', async (req, res) => {
  const { videoFile } = req.body;
  if (!videoFile) return res.status(400).json({ error: 'Missing videoFile' });
  const filePath = path.join(MEDIA_DIR, videoFile);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Not found' });

  const baseName = path.basename(videoFile, path.extname(videoFile));
  const cachePath = path.join(CACHE_DIR, baseName + '_tc.mp4');

  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 1024 * 100)
    return res.json({ ok: true, ready: true });

  if (state.transcoding) return res.json({ ok: false, message: 'Ya hay una transcodificación en progreso' });

  state.transcoding = true; state.transcodingProgress = 0;
  state.activeTranscode = { file: videoFile, cachePath };

  let videoCodec = 'libx264', audioCodec = 'aac', totalDuration = 0;
  let gpuEncoder = null;
  try {
    const meta = await probeFile(filePath);
    totalDuration = parseFloat(meta.format?.duration || 0);
    const vs = meta.streams.find(s => s.codec_type === 'video');
    const as = meta.streams.find(s => s.codec_type === 'audio');
    if (vs?.codec_name === 'h264') videoCodec = 'copy';
    if (as?.codec_name === 'aac') audioCodec = 'copy';
  } catch (_) {}

  // Detect GPU encoder if we need to reencode
  if (videoCodec === 'libx264') {
    gpuEncoder = await detectGpuEncoder();
    if (gpuEncoder) {
      videoCodec = gpuEncoder;
      console.log(`[Prepare] GPU encoder: ${gpuEncoder}`);
    } else {
      console.log('[Prepare] No GPU encoder found, using CPU (libx264 fast)');
    }
  }
  console.log(`[Prepare] ${videoFile}: video=${videoCodec} audio=${audioCodec}`);

  const outputOptions = ['-movflags +faststart', '-avoid_negative_ts make_zero', '-map 0:v:0', '-map 0:a:0'];
  if (videoCodec === 'libx264') outputOptions.push('-preset fast', '-crf 23');
  if (videoCodec === 'h264_nvenc') outputOptions.push('-preset p4', '-cq 23', '-rc vbr', '-b:v 0');
  if (videoCodec === 'h264_qsv')  outputOptions.push('-preset fast', '-global_quality 23');
  if (videoCodec === 'h264_amf')  outputOptions.push('-quality speed', '-qp_i 23', '-qp_p 23');

  ffmpeg(filePath)
    .videoCodec(videoCodec).audioCodec(audioCodec)
    .outputOptions(outputOptions).output(cachePath)
    .on('progress', p => {
      const pct = totalDuration > 0 && p.timemark
        ? Math.min(99, Math.round(timemarkToSec(p.timemark) / totalDuration * 100))
        : Math.min(99, Math.round(p.percent || 0));
      state.transcodingProgress = pct;
      io.emit('transcode-progress', { progress: pct, file: videoFile, remux: videoCodec === 'copy' });
    })
    .on('end', () => {
      state.transcoding = false; state.transcodingProgress = 100; state.activeTranscode = null;
      io.emit('transcode-done', { file: videoFile });
      console.log('[Prepare] Listo:', cachePath);
    })
    .on('error', err => {
      state.transcoding = false; state.activeTranscode = null;
      if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
      io.emit('transcode-error', { error: err.message });
      console.error('[Prepare] Error:', err.message);
    })
    .run();

  res.json({ ok: true, started: true, remux: videoCodec === 'copy' });
});

app.get('/api/transcode-status', (req, res) => {
  const { file } = req.query;
  const baseName = path.basename(file || '', path.extname(file || ''));
  const cachePath = path.join(CACHE_DIR, baseName + '_tc.mp4');
  const ready = fs.existsSync(cachePath) && fs.statSync(cachePath).size > 1024 * 100;
  res.json({ ready, transcoding: state.transcoding, progress: state.transcodingProgress });
});



app.get('/api/gpu-info', async (req, res) => {
  const enc = await detectGpuEncoder();
  res.json({ encoder: enc, available: !!enc });
});

// ─── API: fix MP4 (mover moov atom al inicio con faststart) ──────────────────
app.post('/api/fix-mp4', async (req, res) => {
  const { videoFile } = req.body;
  if (!videoFile) return res.status(400).json({ error: 'Missing videoFile' });
  const filePath = path.join(MEDIA_DIR, videoFile);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Not found' });

  // Only for MP4/M4V
  const ext = path.extname(videoFile).toLowerCase();
  if (!['.mp4', '.m4v'].includes(ext)) return res.json({ ok: true, skipped: true });

  const baseName = path.basename(videoFile, ext);
  const cachePath = path.join(CACHE_DIR, baseName + '_fs.mp4');

  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 1024 * 100) {
    return res.json({ ok: true, ready: true, cachePath });
  }

  if (state.transcoding) return res.json({ ok: false, message: 'Otra operación en progreso' });

  state.transcoding = true; state.transcodingProgress = 0;
  state.activeTranscode = { file: videoFile, cachePath };

  let totalDuration = 0;
  try { const m = await probeFile(filePath); totalDuration = parseFloat(m.format?.duration || 0); } catch(_) {}

  console.log('[FixMP4] Aplicando faststart a:', videoFile);

  ffmpeg(filePath)
    .videoCodec('copy')
    .audioCodec('copy')
    .outputOptions(['-movflags +faststart', '-map 0:v:0', '-map 0:a:0'])
    .output(cachePath)
    .on('progress', p => {
      const pct = totalDuration > 0 && p.timemark
        ? Math.min(99, Math.round(timemarkToSec(p.timemark) / totalDuration * 100))
        : Math.min(99, Math.round(p.percent || 0));
      state.transcodingProgress = pct;
      io.emit('transcode-progress', { progress: pct, file: videoFile, remux: true });
    })
    .on('end', () => {
      state.transcoding = false; state.transcodingProgress = 100; state.activeTranscode = null;
      io.emit('transcode-done', { file: videoFile, faststart: true });
      console.log('[FixMP4] Listo:', cachePath);
    })
    .on('error', err => {
      state.transcoding = false; state.activeTranscode = null;
      if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
      io.emit('transcode-error', { error: err.message });
      console.error('[FixMP4] Error:', err.message);
    })
    .run();

  res.json({ ok: true, started: true });
});

app.get('/api/fixmp4-status', (req, res) => {
  const { file } = req.query;
  const ext = path.extname(file || '').toLowerCase();
  const baseName = path.basename(file || '', ext);
  const cachePath = path.join(CACHE_DIR, baseName + '_fs.mp4');
  const ready = fs.existsSync(cachePath) && fs.statSync(cachePath).size > 1024 * 100;
  res.json({ ready, transcoding: state.transcoding, progress: state.transcodingProgress });
});

// ─── API: discovery ───────────────────────────────────────────────────────────
app.get('/api/discover', async (req, res) => {
  try { res.json({ devices: await discoverDevices() }); }
  catch (e) { res.json({ devices: [], error: e.message }); }
});

function discoverDevices() {
  return new Promise(resolve => {
    const { Client: SSDPClient } = require('node-ssdp');
    const client = new SSDPClient();
    const found = [], seen = new Set();
    client.on('response', (headers, statusCode, rinfo) => {
      const ip = rinfo.address;
      if (!seen.has(ip)) {
        seen.add(ip);
        http.get(`http://${ip}:8008/ssdp/device-desc.xml`, r => {
          let data = '';
          r.on('data', c => data += c);
          r.on('end', () => {
            const m = data.match(/<friendlyName>([^<]+)<\/friendlyName>/);
            found.push({ ip, name: m ? m[1] : `Chromecast (${ip})`, id: ip });
          });
        }).on('error', () => found.push({ ip, name: `Chromecast (${ip})`, id: ip }));
      }
    });
    client.search('urn:dial-multiscreen-org:service:dial:1');
    setTimeout(() => { client.stop(); resolve(found); }, 3000);
  });
}

// ─── API: info del servidor ───────────────────────────────────────────────────
app.get('/api/server-info', (req, res) => {
  res.json({ localIP: getLocalIP(), port: PORT });
});

// ─── API: cast ────────────────────────────────────────────────────────────────
app.post('/api/cast', async (req, res) => {
  const { deviceIp, videoFile, srtFile, embeddedSubTrack, ipOverride } = req.body;
  if (!deviceIp || !videoFile) return res.status(400).json({ error: 'Missing params' });

  const localIP = ipOverride || getLocalIP();
  let videoUrl, subtitleUrl;

  if (needsTranscode(videoFile)) {
    const baseName = path.basename(videoFile, path.extname(videoFile));
    const cachePath = path.join(CACHE_DIR, baseName + '_tc.mp4');
    if (!fs.existsSync(cachePath) || fs.statSync(cachePath).size < 1024 * 100)
      return res.status(202).json({ needsTranscode: true });
    const vToken = registerFileToken(cachePath, 'video/mp4', false);
    videoUrl = `http://${localIP}:${PORT}/t/${vToken}`;
  } else {
    const ext = path.extname(videoFile).toLowerCase();
    const baseName = path.basename(videoFile, ext);
    const fsCache = path.join(CACHE_DIR, baseName + '_fs.mp4');
    // Prefer faststart version if exists
    const serveFrom = (fs.existsSync(fsCache) && fs.statSync(fsCache).size > 1024*100)
      ? fsCache
      : path.join(MEDIA_DIR, videoFile);
    const ct = { '.mp4':'video/mp4', '.m4v':'video/mp4', '.webm':'video/webm' }[ext] || 'video/mp4';
    console.log('[Cast] Serving from:', serveFrom === path.join(MEDIA_DIR, videoFile) ? 'original' : 'faststart cache');
    const vToken = registerFileToken(serveFrom, ct, false);
    videoUrl = `http://${localIP}:${PORT}/t/${vToken}`;
  }

  if (srtFile) {
    const srtPath = path.join(MEDIA_DIR, srtFile);
    const sToken = registerFileToken(srtPath, 'text/vtt', true);
    subtitleUrl = `http://${localIP}:${PORT}/t/${sToken}`;
  } else if (embeddedSubTrack !== undefined && embeddedSubTrack !== '') {
    const videoPath = path.join(MEDIA_DIR, videoFile);
    const subCache = path.join(CACHE_DIR, Buffer.from(videoFile).toString('hex').slice(0,16) + '_sub' + embeddedSubTrack + '.vtt');
    if (!fs.existsSync(subCache)) {
      try {
        await new Promise((resolve, reject) => {
          ffmpeg(videoPath)
            .outputOptions(['-map 0:' + embeddedSubTrack, '-f webvtt'])
            .output(subCache).on('end', resolve).on('error', reject).run();
        });
      } catch(e) { console.error('Sub extract:', e.message); }
    }
    if (fs.existsSync(subCache)) {
      const sToken = registerFileToken(subCache, 'text/vtt', false);
      subtitleUrl = `http://${localIP}:${PORT}/t/${sToken}`;
    }
  }

  console.log(`[Cast] → ${deviceIp}`);
  console.log(`[Cast] Video URL: ${videoUrl}`);
  if (subtitleUrl) console.log(`[Cast] Sub URL:   ${subtitleUrl}`);

  state.currentFile = videoFile;
  state.currentSrt = srtFile || (embeddedSubTrack ? `Track ${embeddedSubTrack}` : null);

  try {
    await startCast(deviceIp, videoUrl, subtitleUrl, videoFile);
    res.json({ ok: true, videoUrl, subtitleUrl, localIP });
  } catch (e) {
    state.status = 'idle';
    console.error('[Cast] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/play',   (req, res) => { if (state.player) state.player.play(() => { state.status = 'casting'; emitStatus(); }); res.json({ ok: true }); });
app.post('/api/pause',  (req, res) => { if (state.player) state.player.pause(() => { state.status = 'paused'; emitStatus(); }); res.json({ ok: true }); });
app.post('/api/seek',   (req, res) => { const { seconds } = req.body; if (state.player) state.player.seek(seconds, () => { state.position = seconds; emitStatus(); }); res.json({ ok: true }); });
app.post('/api/volume', (req, res) => { const { level } = req.body; if (state.client) state.client.setVolume({ level: parseFloat(level) }, () => { state.volume = level; emitStatus(); }); res.json({ ok: true }); });

app.post('/api/stop', (req, res) => {
  if (state.client) {
    try { state.client.stop(state.player, () => {}); } catch (_) {}
    try { state.client.close(); } catch (_) {}
    state.client = null; state.player = null; state.mediaSession = null;
  }
  state.status = 'idle'; state.position = 0; state.duration = 0;
  emitStatus(); res.json({ ok: true });
});

app.get('/api/status', (req, res) => {
  res.json({ ...state, localIP: getLocalIP(), client: undefined, player: undefined });
});

// ─── Cast core ────────────────────────────────────────────────────────────────
async function startCast(deviceIp, videoUrl, subtitleUrl, videoFile) {
  const { Client, DefaultMediaReceiver } = require('castv2-client');
  if (state.client) { try { state.client.close(); } catch (_) {} state.client = null; }

  return new Promise((resolve, reject) => {
    const client = new Client();
    state.status = 'connecting'; emitStatus();

    client.connect(deviceIp, () => {
      console.log('[Cast] Conectado al Chromecast');
      state.client = client;

      client.launch(DefaultMediaReceiver, (err, player) => {
        if (err) { console.error('[Cast] Launch error:', err.message); return reject(err); }
        console.log('[Cast] DefaultMediaReceiver lanzado');
        state.player = player;

        const media = {
          contentId: videoUrl,
          contentType: 'video/mp4',
          streamType: 'BUFFERED',
          // hint: tell Chromecast the content is seekable
          customData: { transcode: false },
          metadata: { type: 0, metadataType: 0, title: path.basename(videoFile, path.extname(videoFile)) },
        };

        if (subtitleUrl) {
          media.tracks = [{
            trackId: 1, type: 'TEXT', trackContentId: subtitleUrl,
            trackContentType: 'text/vtt', name: 'Subtítulos', language: 'es', subtype: 'SUBTITLES',
          }];
          media.textTrackStyle = {
            backgroundColor: '#00000099', edgeType: 'DROP_SHADOW', edgeColor: '#000000FF',
            fontScale: 1.2, fontStyle: 'BOLD', foregroundColor: '#FFFFFFFF', windowType: 'ROUNDED_CORNERS',
          };
        }

        console.log('[Cast] Cargando media...');
        player.load(media, subtitleUrl ? { activeTrackIds: [1] } : {}, (err, status) => {
          if (err) { console.error('[Cast] Load error:', err.message); return reject(err); }
          console.log('[Cast] Media cargada, estado:', status?.playerState, '| idleReason:', status?.idleReason || '-');
          console.log('[Cast] Status detail:', JSON.stringify({ playerState: status?.playerState, idleReason: status?.idleReason, extendedStatus: status?.extendedStatus }));
          state.mediaSession = status;
          state.duration = status?.media?.duration || 0;
          // Auto-play: DefaultMediaReceiver arranca en PAUSED
          player.play(() => {
            state.status = 'casting';
            emitStatus();
          });
          resolve(status);
        });

        player.on('status', s => {
          if (!s?.playerState) return;
          console.log('[Player] state:', s.playerState, '| idleReason:', s.idleReason || '-', '| currentTime:', s.currentTime || 0);
          if (s.idleReason === 'ERROR') console.log('[Player] ERROR detail:', JSON.stringify(s));
          state.position = s.currentTime || 0;
          state.duration = s.media?.duration || state.duration;
          const map = { PLAYING: 'casting', PAUSED: 'paused', IDLE: 'stopped', BUFFERING: 'connecting' };
          state.status = map[s.playerState] || state.status;
          emitStatus();
        });
      });
    });

    client.on('error', err => {
      console.error('[Cast] Client error:', err.message);
      state.status = 'idle'; emitStatus(); reject(err);
    });
  });
}

// ─── Socket.IO ────────────────────────────────────────────────────────────────
function emitStatus() {
  io.emit('status', {
    status: state.status, position: state.position, duration: state.duration,
    volume: state.volume, file: state.currentFile, srt: state.currentSrt,
  });
}
io.on('connection', socket => emitStatus());

// ─── Start ────────────────────────────────────────────────────────────────────
const PORT = 3000;
server.listen(PORT, '0.0.0.0', async () => {
  const localIP = getLocalIP();
  const ffmpegOk = await checkFFmpeg();
  console.log('\n========================================');
  console.log('  ChromeCaster corriendo');
  console.log('========================================');
  console.log(`  URL local:  http://localhost:${PORT}`);
  console.log(`  IP de red:  ${localIP}  <-- esta IP usa el Chromecast`);
  console.log(`  Media:      ${MEDIA_DIR}`);
  console.log(`  FFmpeg:     ${ffmpegOk ? 'OK' : 'NO encontrado (MKV no funcionara)'}`);
  console.log('========================================\n');
  console.log('Logs de requests apareceran aqui abajo:\n');
});
