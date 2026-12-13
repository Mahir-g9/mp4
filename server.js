const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execSync } = require('child_process');
const puppeteer = require('puppeteer-core');

const FPS = 30;

// Phone files for the page: http://assets.local/<path inside this folder>
const ASSETS_DIR = path.resolve(process.env.ASSETS_DIR || path.join(os.homedir(), 'storage', 'shared', 'Yt videos assets'));
const MIME = { '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json', '.js': 'text/javascript', '.mp3': 'audio/mpeg' };

// Keep a rolling copy of Chromium's stderr so failures can show the real reason
let stderrTail = '';
const _origStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (c, ...a) => { stderrTail = (stderrTail + c).slice(-4000); return _origStderrWrite(c, ...a); };
const recentChrome = (n = 8) => stderrTail.split('\n').filter((l) => l.trim() && !/inotify|bus\.cc|dbus/.test(l)).slice(-n).join('\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findSpekoKey() {
    if (process.env.SPEKO_API_KEY) return process.env.SPEKO_API_KEY;
    const paths = [path.join(os.homedir(), '.config', 'speko', 'credentials.json'), path.join(os.homedir(), '.speko_key')];
    for (const p of paths) {
        try {
            const c = fs.readFileSync(p, 'utf8');
            if (p.endsWith('.json')) {
                const j = JSON.parse(c); if (j.api_key) return j.api_key; if (j.SPEKO_API_KEY) return j.SPEKO_API_KEY;
            } else if (c.trim()) return c.trim();
        } catch (e) {}
    }
    return null;
}

const SPEKO_API_KEY = findSpekoKey();
let CHROME_PATH = '/data/data/com.termux/files/usr/bin/chromium';
try { CHROME_PATH = execSync('which chromium || which chromium-browser').toString().trim(); } catch (e) {}

// Termux-friendly Chromium flags. --single-process crashes new headless after page load, so it's opt-in: SINGLE=1 node server.js
const CHROME_REAL = (() => { try { return fs.realpathSync(CHROME_PATH); } catch (e) { return CHROME_PATH; } })();
const CHROME_ARGS = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    ...(process.env.SINGLE ? ['--single-process', '--no-zygote'] : []),
    '--allow-file-access-from-files',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-extensions',
    '--hide-scrollbars',
    '--mute-audio',
    '--no-first-run',
    ...(process.env.TERMUX_VERSION ? [`--browser-subprocess-path=${CHROME_REAL}`] : []),
    '--host-resolver-rules=MAP * ~NOTFOUND' // no internet inside Chromium: fail DNS instantly instead of hanging
];

// Graphics modes, tried in order until WebGL survives (a crashed GPU process shows as a white box with a sad face).
// Force one with GL_MODE=0..3, e.g. GL_MODE=1 render-talk
const SW = ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
const GL_MODES = [
    { name: 'swangle-webgl', args: ['--use-gl=angle', '--use-angle=swiftshader-webgl', ...SW], lite: false },
    { name: 'swangle-webgl+lite', args: ['--use-gl=angle', '--use-angle=swiftshader-webgl', ...SW], lite: true },
    { name: 'software+lite', args: ['--disable-gpu', ...SW], lite: true },
    { name: 'swiftshader-gl+lite', args: ['--use-gl=angle', '--use-angle=swiftshader', ...SW], lite: true }
];
const START_MODE = Math.max(0, Math.min(GL_MODES.length - 1, Number(process.env.GL_MODE) || 0));

// Runs in the blank page: which GL is this, and does a trivial draw + readback survive?
const GL_PROBE = () => {
    try {
        const c = document.createElement('canvas'); c.width = c.height = 16;
        const gl = c.getContext('webgl');
        if (!gl) return 'no WebGL';
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        const who = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)).slice(0, 70);
        gl.clearColor(1, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
        const a = new Uint8Array(4); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, a);
        const sh = (t, src) => { const o = gl.createShader(t); gl.shaderSource(o, src); gl.compileShader(o); return o; };
        const p = gl.createProgram();
        gl.attachShader(p, sh(gl.VERTEX_SHADER, 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}'));
        gl.attachShader(p, sh(gl.FRAGMENT_SHADER, 'precision mediump float;void main(){gl_FragColor=vec4(0.,1.,0.,1.);}'));
        gl.linkProgram(p); gl.useProgram(p);
        const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        const l = gl.getAttribLocation(p, 'a'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 2, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        const d = new Uint8Array(4); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, d);
        const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
        return `${who} | clear ${a.join(',')} | draw ${d.join(',')}`;
    } catch (e) { return 'probe error: ' + e.message; }
};

const app = express();
app.get('/healthz', (req, res) => res.send('ok'));
if (process.env.APP_PASSWORD) app.use((req, res, next) => {
    const pass = Buffer.from((req.headers.authorization || '').split(' ')[1] || '', 'base64').toString().split(':').slice(1).join(':');
    if (pass === process.env.APP_PASSWORD) return next();
    res.set('WWW-Authenticate', 'Basic realm="MP4 Renderer"').status(401).send('Password required');
});
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

let activeJob = null;

function cancelJob(job) {
    if (!job) return;
    job.cancelled = true;
    try { job.ffmpeg?.kill('SIGKILL'); } catch (e) {}
    try { job.browser?.process()?.kill('SIGKILL'); } catch (e) {}
    try { job.browser?.close().catch(() => {}); } catch (e) {}
    if (activeJob === job) activeJob = null;
}

function runFfmpeg(args, job) {
    return new Promise((resolve, reject) => {
        // stdout ignored + stderr drained, otherwise ffmpeg can block on a full pipe and hang
        const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
        if (job) job.ffmpeg = ff;
        let err = '';
        ff.stderr.on('data', (d) => { err = (err + d).slice(-800); });
        ff.on('error', reject);
        ff.on('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err}`)));
    });
}

// Chromium on Termux can't reach the internet, so Node downloads CDN scripts and inlines them
const scriptCache = new Map();
async function fetchText(url) {
    if (scriptCache.has(url)) return scriptCache.get(url);
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const t = await r.text();
    scriptCache.set(url, t);
    return t;
}
async function inlineRemoteScripts(html, log) {
    const re = /<script\b([^>]*?)\bsrc\s*=\s*["'](https?:\/\/[^"']+)["']([^>]*)>\s*<\/script>/gi;
    for (const m of [...html.matchAll(re)]) {
        const [full, pre, url, post] = m;
        if (/type\s*=\s*["']module["']/i.test(pre + post)) continue;
        try {
            const code = await fetchText(url);
            log(`⬇️ Inlined ${url.split('/').pop().split('?')[0]} (${Math.round(code.length / 1024)}KB)`);
            html = html.replace(full, () => `<script>${code.replace(/<\/script/gi, '<\\/script')}</script>`);
        } catch (e) { log(`⚠️ Could not download ${url}: ${e.message}`); }
    }
    const im = html.match(/(<script\b[^>]*type\s*=\s*["']importmap["'][^>]*>)([\s\S]*?)(<\/script>)/i);
    if (im) {
        try {
            const map = JSON.parse(im[2]);
            for (const [k, v] of Object.entries(map.imports || {})) {
                if (!/^https?:\/\//.test(v)) continue;
                const code = await fetchText(v);
                map.imports[k] = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
                log(`⬇️ Inlined import "${k}" (${Math.round(code.length / 1024)}KB)`);
            }
            html = html.replace(im[0], () => im[1] + JSON.stringify(map) + im[3]);
        } catch (e) { log(`⚠️ Importmap not inlined: ${e.message}`); }
    }
    return html;
}

app.post('/api/cancel', (req, res) => {
    if (activeJob) { cancelJob(activeJob); return res.json({ success: true }); }
    res.json({ success: false });
});

function generateASS(text, duration) {
    const words = text.trim().split(/\s+/).filter(Boolean);
    const chunks = []; for (let i = 0; i < words.length; i += 4) chunks.push(words.slice(i, i + 4));
    const header = `[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,sans-serif,70,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,2,60,60,300,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
    let events = ''; const step = duration / chunks.length;
    const fmt = (sec) => `${Math.floor(sec/3600)}:${String(Math.floor((sec%3600)/60)).padStart(2,'0')}:${String(Math.floor(sec%60)).padStart(2,'0')}.00`;
    chunks.forEach((c, i) => { events += `Dialogue: 0,${fmt(i*step)},${fmt((i+1)*step)},Default,,0,0,0,,${c.join(' ')}\n`; });
    return header + events;
}

app.post('/api/render', async (req, res) => {
    const { html, captions } = req.body || {};
    if (!html || !captions) return res.status(400).json({ error: 'Missing HTML or captions' });

    // ndjson (not text/plain) so Android Chrome doesn't buffer the first KB for MIME sniffing
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const send = (data) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(data) + '\n'); };
    const log = (msg) => send({ type: 'log', message: msg });
    const preview = (b64, frame) => send({ type: 'preview', image: b64, frame });

    if (activeJob) cancelJob(activeJob);
    const job = { cancelled: false, browser: null, ffmpeg: null };
    activeJob = job;
    res.on('close', () => { if (!res.writableEnded) cancelJob(job); });
    const alive = () => { if (job.cancelled) throw new Error('Cancelled by user'); };

    const workDir = fs.mkdtempSync(path.join(os.homedir(), 'render-'));
    const htmlPath = path.join(workDir, 'index.html');
    const rawAudioPath = path.join(workDir, 'raw.bin');
    const audioPath = path.join(workDir, 'voice.m4a');
    const assPath = path.join(workDir, 'captions.ass');
    const framesDir = path.join(workDir, 'frames');
    const outPath = path.join(workDir, 'out.mp4');

    fs.mkdirSync(framesDir);
    fs.writeFileSync(htmlPath, html);

    try {
        if (!SPEKO_API_KEY) throw new Error('No Speko API key found (set SPEKO_API_KEY or ~/.speko_key)');

        if (!fs.existsSync(ASSETS_DIR)) log(`⚠️ Assets folder not found: ${ASSETS_DIR} (run termux-setup-storage once)`);
        log("📦 Inlining CDN scripts...");
        const finalHtml = await inlineRemoteScripts(html, log);

        log("🎤 1/5 Generating voiceover via Speko...");
        const ttsRes = await fetch('https://api.speko.dev/v1/synthesize', {
            method: 'POST', headers: { 'Authorization': `Bearer ${SPEKO_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: captions, intent: { language: "en-US" }, voice: "google:Puck", speed: 1.0 })
        });
        if (!ttsRes.ok) throw new Error(`Speko API failed: ${ttsRes.status} ${(await ttsRes.text()).slice(0, 200)}`);
        fs.writeFileSync(rawAudioPath, Buffer.from(await ttsRes.arrayBuffer()));
        alive();

        log("🔊 2/5 Converting audio...");
        await runFfmpeg(['-f', 's16le', '-ar', '24000', '-ac', '1', '-i', rawAudioPath, '-c:a', 'aac', '-b:a', '192k', audioPath], job);

        const duration = parseFloat(execSync(`ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "${audioPath}"`).toString().trim());
        const totalFrames = Math.ceil(duration * FPS);
        fs.writeFileSync(assPath, generateASS(captions, duration));
        alive();

        let browser, page, hasSeek = false, glOk = false;
        const reqCache = new Map();
        for (let attempt = 0; attempt < GL_MODES.length && !glOk; attempt++) {
            const mode = GL_MODES[(START_MODE + attempt) % GL_MODES.length];
            if (attempt === 0) log(`🧭 Chromium binary: ${CHROME_REAL}`);
            log(`📸 3/5 Launching Chromium [${mode.name}] (${totalFrames} frames, ${duration.toFixed(1)}s)...`);
            // Capture Chromium's own stderr so a failed launch shows the real reason
            let chromeErr = '';
            const origWrite = process.stderr.write.bind(process.stderr);
            process.stderr.write = (c, ...a) => { chromeErr = (chromeErr + c).slice(-2000); return origWrite(c, ...a); };
            try {
                browser = await puppeteer.launch({
                    executablePath: CHROME_PATH,
                    headless: true,
                    dumpio: true,
                    args: [...CHROME_ARGS, ...mode.args],
                    userDataDir: path.join(workDir, 'profile'),
                    defaultViewport: { width: 1080, height: 1920, deviceScaleFactor: 1 },
                    timeout: 120000,
                    protocolTimeout: 180000
                });
            } catch (e) {
                log('🪵 Chromium output:\n' + (chromeErr.trim().split('\n').slice(-8).join('\n') || '(nothing printed)'));
                throw e;
            } finally {
                process.stderr.write = origWrite;
            }
            job.browser = browser;
            browser.on('disconnected', () => { if (!job.cancelled && job.browser) log('💥 Chromium disconnected (crashed?). Check ~/renderer/server.log'); });
            alive();

            page = await browser.newPage();
            page.on('console', (m) => { if (!/GL Driver Message|GPU stall/.test(m.text())) log(`🖥️ ${m.type()}: ${m.text().slice(0, 200)}`); });
            const pageErrors = [];
            page.on('pageerror', (e) => { pageErrors.push(String(e.message).slice(0, 200)); log(`💥 Page error: ${pageErrors[pageErrors.length - 1]}`); });
            page.on('error', (e) => log(`💥 Page crashed: ${e.message}`));
            // Chromium has no internet here: Node serves every http(s) file (CDN scripts, .glb, textures, phone files)
            let pending = 0, fetched = 0;
            await page.setRequestInterception(true);
            page.on('request', async (r) => {
                const url = r.url();
                if (!url.startsWith('http')) return r.continue();
                pending++;
                try {
                    let hit = reqCache.get(url);
                    if (!hit && new URL(url).hostname === 'assets.local') {
                        const file = path.resolve(ASSETS_DIR, decodeURIComponent(new URL(url).pathname).replace(/^\/+/, ''));
                        if (!file.startsWith(ASSETS_DIR + path.sep) || !fs.existsSync(file)) throw new Error(`file not found: ${file}`);
                        hit = { status: 200, type: MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', body: fs.readFileSync(file) };
                        reqCache.set(url, hit);
                        fetched++;
                        log(`📁 ${path.basename(file)} (${Math.round(hit.body.length / 1024)}KB, from phone)`);
                    }
                    if (!hit) {
                        const resp = await fetch(url, { signal: AbortSignal.timeout(60000) });
                        hit = { status: resp.status, type: resp.headers.get('content-type') || 'application/octet-stream', body: Buffer.from(await resp.arrayBuffer()) };
                        reqCache.set(url, hit);
                        fetched++;
                        log(`🌐 ${url.split('/').pop().split('?')[0]} (${Math.round(hit.body.length / 1024)}KB, HTTP ${hit.status})`);
                    }
                    await r.respond({ status: hit.status, contentType: hit.type, headers: { 'Access-Control-Allow-Origin': '*' }, body: hit.body });
                } catch (e) {
                    log(`🚫 ${url.slice(0, 80)}: ${e.message}`);
                    try { await r.abort(); } catch (_) {}
                } finally { pending--; }
            });
            page.on('requestfailed', (r) => log(`🚫 Request failed: ${r.url().slice(0, 100)}`));

            try {
                const t = Date.now();
                const r = await Promise.race([
                    page.evaluate(GL_PROBE),
                    sleep(15000).then(() => 'TIMEOUT (Chromium itself is stuck)')
                ]);
                log(`🧪 GL probe: ${r} (${Date.now() - t}ms)`);
            } catch (e) { log(`🧪 Blank-page test failed: ${e.message}`); }

            // Termux SwiftShader often fails WebGL2 and then loses the whole GL channel. Block it so Three.js falls back
            // to WebGL1 (Three r128-r162). Set WEBGL2=1 to allow it. Also records every context the page asks for.
            const glPatch = (allow2, lite) => {
                if (lite && !window.__liteDone) {
                    window.__liteDone = true;
                    let three;
                    Object.defineProperty(window, 'THREE', { configurable: true, get() { return three; }, set(v) {
                        three = v;
                        queueMicrotask(() => { try {
                            if (!v || !v.MeshLambertMaterial || v.__lite) return;
                            v.__lite = true;
                            const DROP = ['roughness', 'metalness', 'roughnessMap', 'metalnessMap', 'envMapIntensity', 'normalMap', 'normalScale', 'aoMap', 'aoMapIntensity', 'clearcoat', 'clearcoatRoughness', 'transmission', 'sheen', 'ior', 'reflectivity', 'bumpMap', 'bumpScale', 'displacementMap', 'displacementScale', 'flatShading'];
                            class Lite extends v.MeshLambertMaterial { setValues(vals) { if (vals) { vals = { ...vals }; DROP.forEach((k) => delete vals[k]); } super.setValues(vals); } }
                            v.MeshStandardMaterial = Lite; v.MeshPhysicalMaterial = Lite;
                        } catch (e) { console.warn('lite materials failed: ' + e.message); } });
                    } });
                }
                window.__gl = [];
                window.__ctx = [];
                const orig = HTMLCanvasElement.prototype.getContext;
                HTMLCanvasElement.prototype.getContext = function (type, ...a) {
                    if (type === 'webgl2' && !allow2) { window.__gl.push('webgl2 blocked'); return null; }
                    const ctx = orig.call(this, type, ...a);
                    if (/webgl/.test(String(type))) { window.__gl.push(`${type} ${ctx ? 'ok' : 'FAILED'}`); if (ctx) window.__ctx.push(ctx); }
                    return ctx;
                };
            };
            await page.evaluateOnNewDocument(glPatch, !!process.env.WEBGL2, mode.lite);
            await page.evaluate(glPatch, !!process.env.WEBGL2, mode.lite);

            log("🔗 Loading HTML...");
            try {
                await page.setContent(finalHtml, { waitUntil: 'domcontentloaded', timeout: 30000 }); // no file:// navigation
            } catch (e) {
                log("⚠️ Page load timed out. Chromium said:\n" + (recentChrome() || "(nothing)"));
            }
            alive();

            try {
                await page.waitForFunction('typeof window.seek === "function"', { timeout: 20000 });
            } catch (e) {
                log("⚠️ window.seek not found after 20s.");
            }

            // wait until models/textures finished loading (1s of no pending requests, max 60s)
            for (let quiet = 0, waited = 0; quiet < 5 && waited < 60000; waited += 200) { quiet = pending === 0 ? quiet + 1 : 0; await sleep(200); }
            log(`🌐 Page loaded ${fetched} files`);
            await sleep(1000); // let models finish parsing

            const info = await page.evaluate(() => {
                return { seek: typeof window.seek === 'function', gl: window.__gl || [], canvases: document.querySelectorAll('canvas').length, three: typeof THREE !== 'undefined', gltf: typeof THREE !== 'undefined' && !!THREE.GLTFLoader };
            }).catch(() => null);
            if (!info) {
                log('💥 Chromium crashed while loading the page.');
                job.browser = null; await browser.close().catch(() => {});
                if (attempt === GL_MODES.length - 1) throw new Error('Chromium keeps crashing on this page. See the log lines above.');
                log('🔁 Trying the next graphics mode...');
                continue;
            }
            hasSeek = info.seek;
            log(`🧪 seek: ${info.seek ? '✅' : '❌'} | WebGL asks: ${info.gl.join(', ') || 'none'} | canvas: ${info.canvases} | THREE: ${info.three ? '✅' : '❌'} | GLTFLoader: ${info.gltf ? '✅' : '❌'}`);
            if (!hasSeek) {
                if (attempt < GL_MODES.length - 1 && pageErrors.some((m) => /webgl/i.test(m))) {
                    log('🔁 Page could not create WebGL, trying the next graphics mode...');
                    job.browser = null; await browser.close().catch(() => {});
                    continue;
                }
        if (!hasSeek) throw new Error('window.seek(t) is not defined, so the video would only show the background. Page errors: ' + (pageErrors.slice(-3).join(' | ') || 'none') + '. Chromium: ' + (recentChrome(5) || 'nothing') + '. WebGL asks: ' + (info.gl.join(', ') || 'none'));
            }

            // Health check: draw a couple of frames, then make sure the GPU process did not die (white box + sad face)
            const health = await page.evaluate(async () => {
                try { await window.seek(0); await window.seek(0.1); } catch (e) {}
                await new Promise((r) => setTimeout(r, 800));
                const ctxs = window.__ctx || [];
                return { contexts: ctxs.length, lost: ctxs.filter((c) => c.isContextLost()).length };
            }).catch((e) => ({ error: String(e.message || e) }));
            log(`🧪 Graphics [${mode.name}]: ${health.error ? 'Chromium crashed: ' + health.error.slice(0, 80) : `${health.contexts} WebGL context(s), ${health.lost} lost`}`);
            if (health.error || health.lost > 0) {
                log('⚠️ WebGL died. Chromium said:\n' + (recentChrome(6) || '(nothing)'));
                job.browser = null; await browser.close().catch(() => {});
                if (attempt === GL_MODES.length - 1) throw new Error('WebGL crashed in every graphics mode on this device. See the Chromium lines above.');
                log('🔁 Trying the next graphics mode...');
                continue;
            }
            glOk = true;
        }
        await sleep(500);

        let firstBuf = null;
        const framesPerChunk = 300; // 10 seconds at 30fps
        const numChunks = Math.ceil(totalFrames / framesPerChunk);
        
        log(`🍰 Splitting into ${numChunks} chunks of 10 seconds each...`);

        for (let chunk = 0; chunk < numChunks; chunk++) {
            const startFrame = chunk * framesPerChunk;
            const endFrame = Math.min(totalFrames, startFrame + framesPerChunk);
            
            log(`🎬 Rendering Chunk ${chunk + 1}/${numChunks} (Frames ${startFrame}-${endFrame})...`);
            
            // Restart Chromium for each chunk to prevent memory crashes
            const chunkBrowser = await puppeteer.launch({
                executablePath: CHROME_PATH, headless: true, dumpio: false, args: CHROME_ARGS,
                userDataDir: path.join(workDir, 'profile_' + chunk),
                defaultViewport: { width: 720, height: 1280, deviceScaleFactor: 1 }
            });
            const chunkPage = await chunkBrowser.newPage();
            await chunkPage.setContent(finalHtml, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await chunkPage.waitForFunction('typeof window.seek === "function"', { timeout: 20000 });
            await sleep(2000); // Let assets load

            for (let i = startFrame; i < endFrame; i++) {
                if (!activeJob) throw new Error("Cancelled by user");
                
                const t0 = Date.now();
                await chunkPage.evaluate(async (t) => {
                    await window.seek(t);
                    await Promise.race([
                        new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
                        new Promise((r) => setTimeout(r, 150))
                    ]);
                }, i / FPS);

                // Fast capture directly from canvas
                const frameBase64 = await chunkPage.evaluate(() => {
                    return document.querySelector('canvas').toDataURL('image/jpeg', 0.8).split(',')[1];
                });
                const framePath = path.join(framesDir, `frame_${String(i).padStart(5, '0')}.jpg`);
                fs.writeFileSync(framePath, frameBase64, 'base64');
                
                const ms = Date.now() - t0;

                if (i === 0 || i % 30 === 0 || i === totalFrames - 1) {
                    const buf = fs.readFileSync(framePath);
                    preview(buf.toString('base64'), i + 1);
                    log(`🎞️ Frame ${i + 1} / ${totalFrames} (${ms}ms)`);
                }
            }
            await chunkBrowser.close();
            log(`✅ Chunk ${chunk + 1} done.`);
        }
        
        job.browser = null; await browser.close().catch(() => {});
                if (attempt === GL_MODES.length - 1) throw new Error('Chromium keeps crashing on this page. See the log lines above.');
                log('🔁 Trying the next graphics mode...');
                continue;
            }
            hasSeek = info.seek;
            log(`🧪 seek: ${info.seek ? '✅' : '❌'} | WebGL asks: ${info.gl.join(', ') || 'none'} | canvas: ${info.canvases} | THREE: ${info.three ? '✅' : '❌'} | GLTFLoader: ${info.gltf ? '✅' : '❌'}`);
            if (!hasSeek) {
                if (attempt < GL_MODES.length - 1 && pageErrors.some((m) => /webgl/i.test(m))) {
                    log('🔁 Page could not create WebGL, trying the next graphics mode...');
                    job.browser = null; await browser.close().catch(() => {});
                    continue;
                }
        if (!hasSeek) throw new Error('window.seek(t) is not defined, so the video would only show the background. Page errors: ' + (pageErrors.slice(-3).join(' | ') || 'none') + '. Chromium: ' + (recentChrome(5) || 'nothing') + '. WebGL asks: ' + (info.gl.join(', ') || 'none'));
            }

            // Health check: draw a couple of frames, then make sure the GPU process did not die (white box + sad face)
            const health = await page.evaluate(async () => {
                try { await window.seek(0); await window.seek(0.1); } catch (e) {}
                await new Promise((r) => setTimeout(r, 800));
                const ctxs = window.__ctx || [];
                return { contexts: ctxs.length, lost: ctxs.filter((c) => c.isContextLost()).length };
            }).catch((e) => ({ error: String(e.message || e) }));
            log(`🧪 Graphics [${mode.name}]: ${health.error ? 'Chromium crashed: ' + health.error.slice(0, 80) : `${health.contexts} WebGL context(s), ${health.lost} lost`}`);
            if (health.error || health.lost > 0) {
                log('⚠️ WebGL died. Chromium said:\n' + (recentChrome(6) || '(nothing)'));
                job.browser = null; await browser.close().catch(() => {});
                if (attempt === GL_MODES.length - 1) throw new Error('WebGL crashed in every graphics mode on this device. See the Chromium lines above.');
                log('🔁 Trying the next graphics mode...');
                continue;
            }
            glOk = true;
        }
        await sleep(500);

        let firstBuf = null;
        for (let i = 0; i < totalFrames; i++) {
            alive();
            const t0 = Date.now();

            if (hasSeek) {
                await page.evaluate(async (t) => {
                    await window.seek(t);
                    await Promise.race([
                        new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
                        new Promise((r) => setTimeout(r, 150))
                    ]);
                }, i / FPS);
            }

            const framePath = path.join(framesDir, `frame_${String(i).padStart(5, '0')}.jpg`);
            await page.screenshot({ path: framePath, type: 'jpeg', quality: 90, optimizeForSpeed: true });
            const ms = Date.now() - t0;

            if (i === 0 || i % 10 === 0 || i === totalFrames - 1) {
                const buf = fs.readFileSync(framePath);
                preview(buf.toString('base64'), i + 1);
            }
            if (i < 3 || i % 10 === 0 || i === totalFrames - 1) {
                log(`🎞️ Frame ${i + 1} / ${totalFrames} (${ms}ms)`);
            }
        }
        
        job.browser = null; await browser.close().catch(() => {});
                if (attempt === GL_MODES.length - 1) throw new Error('Chromium keeps crashing on this page. See the log lines above.');
                log('🔁 Trying the next graphics mode...');
                continue;
            }
            hasSeek = info.seek;
            log(`🧪 seek: ${info.seek ? '✅' : '❌'} | WebGL asks: ${info.gl.join(', ') || 'none'} | canvas: ${info.canvases} | THREE: ${info.three ? '✅' : '❌'} | GLTFLoader: ${info.gltf ? '✅' : '❌'}`);
            if (!hasSeek) {
                if (attempt < GL_MODES.length - 1 && pageErrors.some((m) => /webgl/i.test(m))) {
                    log('🔁 Page could not create WebGL, trying the next graphics mode...');
                    job.browser = null; await browser.close().catch(() => {});
                    continue;
                }
        if (!hasSeek) throw new Error('window.seek(t) is not defined, so the video would only show the background. Page errors: ' + (pageErrors.slice(-3).join(' | ') || 'none') + '. Chromium: ' + (recentChrome(5) || 'nothing') + '. WebGL asks: ' + (info.gl.join(', ') || 'none'));
            }

            // Health check: draw a couple of frames, then make sure the GPU process did not die (white box + sad face)
            const health = await page.evaluate(async () => {
                try { await window.seek(0); await window.seek(0.1); } catch (e) {}
                await new Promise((r) => setTimeout(r, 800));
                const ctxs = window.__ctx || [];
                return { contexts: ctxs.length, lost: ctxs.filter((c) => c.isContextLost()).length };
            }).catch((e) => ({ error: String(e.message || e) }));
            log(`🧪 Graphics [${mode.name}]: ${health.error ? 'Chromium crashed: ' + health.error.slice(0, 80) : `${health.contexts} WebGL context(s), ${health.lost} lost`}`);
            if (health.error || health.lost > 0) {
                log('⚠️ WebGL died. Chromium said:\n' + (recentChrome(6) || '(nothing)'));
                job.browser = null; await browser.close().catch(() => {});
                if (attempt === GL_MODES.length - 1) throw new Error('WebGL crashed in every graphics mode on this device. See the Chromium lines above.');
                log('🔁 Trying the next graphics mode...');
                continue;
            }
            glOk = true;
        }
        await sleep(500);

        let firstBuf = null;
        const framesPerChunk = 300; // 10 seconds at 30fps
        const numChunks = Math.ceil(totalFrames / framesPerChunk);
        
        log(`🍰 Splitting into ${numChunks} chunks of 10 seconds each...`);

        for (let chunk = 0; chunk < numChunks; chunk++) {
            const startFrame = chunk * framesPerChunk;
            const endFrame = Math.min(totalFrames, startFrame + framesPerChunk);
            
            log(`🎬 Rendering Chunk ${chunk + 1}/${numChunks} (Frames ${startFrame}-${endFrame})...`);
            
            // Restart Chromium for each chunk to prevent memory crashes
            const chunkBrowser = await puppeteer.launch({
                executablePath: CHROME_PATH, headless: true, dumpio: false, args: CHROME_ARGS,
                userDataDir: path.join(workDir, 'profile_' + chunk),
                defaultViewport: { width: 720, height: 1280, deviceScaleFactor: 1 }
            });
            const chunkPage = await chunkBrowser.newPage();
            await chunkPage.setContent(finalHtml, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await chunkPage.waitForFunction('typeof window.seek === "function"', { timeout: 20000 });
            await sleep(2000); // Let assets load

            for (let i = startFrame; i < endFrame; i++) {
                alive();
                const t0 = Date.now();
                await chunkPage.evaluate(async (t) => {
                    await window.seek(t);
                    await Promise.race([
                        new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
                        new Promise((r) => setTimeout(r, 150))
                    ]);
                }, i / FPS);

                // FAST CAPTURE: Extract pixels directly from the canvas
                const frameBase64 = await chunkPage.evaluate(() => {
                    return document.querySelector('canvas').toDataURL('image/jpeg', 0.8).split(',')[1];
                });
                const framePath = path.join(framesDir, `frame_${String(i).padStart(5, '0')}.jpg`);
                fs.writeFileSync(framePath, frameBase64, 'base64');
                const ms = Date.now() - t0;

                if (i === 0 || i % 30 === 0 || i === totalFrames - 1) {
                    const buf = fs.readFileSync(framePath);
                    preview(buf.toString('base64'), i + 1);
                    log(`🎞️ Frame ${i + 1} / ${totalFrames} (${ms}ms)`);
                }
            }
            await chunkBrowser.close();
            log(`✅ Chunk ${chunk + 1} done.`);
        }
        
        job.browser = null; await browser.close().catch(() => {});
                if (attempt === GL_MODES.length - 1) throw new Error('Chromium keeps crashing on this page. See the log lines above.');
                log('🔁 Trying the next graphics mode...');
                continue;
            }
            hasSeek = info.seek;
            log(`🧪 seek: ${info.seek ? '✅' : '❌'} | WebGL asks: ${info.gl.join(', ') || 'none'} | canvas: ${info.canvases} | THREE: ${info.three ? '✅' : '❌'} | GLTFLoader: ${info.gltf ? '✅' : '❌'}`);
            if (!hasSeek) {
                if (attempt < GL_MODES.length - 1 && pageErrors.some((m) => /webgl/i.test(m))) {
                    log('🔁 Page could not create WebGL, trying the next graphics mode...');
                    job.browser = null; await browser.close().catch(() => {});
                    continue;
                }
        if (!hasSeek) throw new Error('window.seek(t) is not defined, so the video would only show the background. Page errors: ' + (pageErrors.slice(-3).join(' | ') || 'none') + '. Chromium: ' + (recentChrome(5) || 'nothing') + '. WebGL asks: ' + (info.gl.join(', ') || 'none'));
            }

            // Health check: draw a couple of frames, then make sure the GPU process did not die (white box + sad face)
            const health = await page.evaluate(async () => {
                try { await window.seek(0); await window.seek(0.1); } catch (e) {}
                await new Promise((r) => setTimeout(r, 800));
                const ctxs = window.__ctx || [];
                return { contexts: ctxs.length, lost: ctxs.filter((c) => c.isContextLost()).length };
            }).catch((e) => ({ error: String(e.message || e) }));
            log(`🧪 Graphics [${mode.name}]: ${health.error ? 'Chromium crashed: ' + health.error.slice(0, 80) : `${health.contexts} WebGL context(s), ${health.lost} lost`}`);
            if (health.error || health.lost > 0) {
                log('⚠️ WebGL died. Chromium said:\n' + (recentChrome(6) || '(nothing)'));
                job.browser = null; await browser.close().catch(() => {});
                if (attempt === GL_MODES.length - 1) throw new Error('WebGL crashed in every graphics mode on this device. See the Chromium lines above.');
                log('🔁 Trying the next graphics mode...');
                continue;
            }
            glOk = true;
        }
        await sleep(500);

        let firstBuf = null;
        for (let i = 0; i < totalFrames; i++) {
            alive();
            const t0 = Date.now();

            if (hasSeek) {
                await page.evaluate(async (t) => {
                    await window.seek(t);
                    await Promise.race([
                        new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
                        new Promise((r) => setTimeout(r, 150))
                    ]);
                }, i / FPS);
            }

            const framePath = path.join(framesDir, `frame_${String(i).padStart(5, '0')}.jpg`);
            await page.screenshot({ path: framePath, type: 'jpeg', quality: 90, optimizeForSpeed: true });
            if (i % 10 === 0) {
                const lost = await page.evaluate(() => (window.__ctx || []).filter((c) => c.isContextLost()).length).catch(() => -1);
                if (lost !== 0) throw new Error(`WebGL context lost at frame ${i + 1} (GPU process crashed). Chromium: ${recentChrome(5) || 'nothing'}`);
            }
            const ms = Date.now() - t0;

            if (i === 0 || i % 10 === 0 || i === totalFrames - 1) {
                const buf = fs.readFileSync(framePath);
                preview(buf.toString('base64'), i + 1);
                if (i === 0) firstBuf = buf;
                else if (i === 10 && firstBuf && buf.equals(firstBuf)) log('⚠️ Frame 11 is IDENTICAL to frame 1 — animation or seek() is not updating the scene.');
            }
            if (i < 3 || i % 10 === 0 || i === totalFrames - 1) {
                log(`🎞️ Frame ${i + 1} / ${totalFrames} (${ms}ms, ${Math.round(fs.statSync(framePath).size / 1024)}KB)`);
            }
            if (!hasSeek) await sleep(1000 / FPS);
        }

        job.browser = null;
        await browser.close().catch(() => {});
        alive();

        log("🎬 4/5 Stitching video with FFmpeg...");
        await runFfmpeg([
            '-framerate', String(FPS), '-i', `${framesDir}/frame_%05d.jpg`, '-i', audioPath,
            '-vf', `ass=${assPath}`,
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-shortest', '-movflags', '+faststart', outPath
        ], job);

        log("📦 5/5 Finalizing...");
        send({ type: 'done', video: fs.readFileSync(outPath).toString('base64') });
    } catch (err) {
        console.error(err);
        if (!job.cancelled) log(`❌ Error: ${err.message}`);
    } finally {
        cancelJob(job);
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) {}
        res.end();
    }
});

const shutdown = () => { cancelJob(activeJob); setTimeout(() => process.exit(0), 300); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', (e) => console.error('uncaught:', e));
process.on('unhandledRejection', (e) => console.error('unhandled:', e));

app.listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('✅ Server running on port ' + (process.env.PORT || 3000)));
