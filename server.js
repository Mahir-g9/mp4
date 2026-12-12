const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execSync } = require('child_process');
const puppeteer = require('puppeteer-core');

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

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.static('public'));

let activeJob = null; // Keeps track of the current process to allow cancelling

app.post('/api/cancel', (req, res) => {
    if (activeJob) {
        try { activeJob.browser?.close(); } catch(e){}
        try { activeJob.ffmpeg?.kill('SIGKILL'); } catch(e){}
        activeJob = null;
        return res.json({ success: true });
    }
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
    const { html, captions } = req.body;
    if (!html || !captions) return res.status(400).json({ error: 'Missing HTML or captions' });

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    
    const send = (data) => res.write(JSON.stringify(data) + '\n');
    const log = (msg) => send({ type: 'log', message: msg });
    const preview = (b64) => send({ type: 'preview', image: b64 });

    const workDir = fs.mkdtempSync(path.join(os.homedir(), 'render-'));
    const htmlPath = path.join(workDir, 'index.html');
    const rawAudioPath = path.join(workDir, 'raw.bin');
    const audioPath = path.join(workDir, 'voice.m4a');
    const assPath = path.join(workDir, 'captions.ass');
    const framesDir = path.join(workDir, 'frames');
    const outPath = path.join(workDir, 'out.mp4');

    fs.mkdirSync(framesDir);
    fs.writeFileSync(htmlPath, html);
    activeJob = { browser: null, ffmpeg: null };

    try {
        log("🎤 1/5 Generating voiceover via Speko...");
        const ttsRes = await fetch('https://api.speko.dev/v1/synthesize', {
            method: 'POST', headers: { 'Authorization': `Bearer ${SPEKO_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: captions, intent: { language: "en-US" }, voice: "google:Puck", speed: 1.0 })
        });
        if (!ttsRes.ok) throw new Error(`Speko API failed: ${ttsRes.status}`);
        fs.writeFileSync(rawAudioPath, Buffer.from(await ttsRes.arrayBuffer()));

        log("🔊 2/5 Converting audio...");
        await new Promise((resolve, reject) => {
            const ff = spawn('ffmpeg', ['-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', rawAudioPath, '-c:a', 'aac', '-b:a', '192k', audioPath]);
            ff.on('close', (code) => code === 0 ? resolve() : reject(new Error('Audio conversion failed')));
        });
        
        const duration = parseFloat(execSync(`ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "${audioPath}"`).toString().trim());
        const totalFrames = Math.ceil(duration * 30);
        fs.writeFileSync(assPath, generateASS(captions, duration));

        log(`📸 3/5 Launching Chromium to capture ${totalFrames} frames...`);
        const browser = await puppeteer.launch({ executablePath: CHROME_PATH, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
        activeJob.browser = browser;
        
        const page = await browser.newPage();
        await page.setViewport({ width: 1080, height: 1920 });
        
        log("🔗 Loading HTML...");
        try {
            await page.goto(`file://${htmlPath}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
        } catch (e) {
            log("⚠️ Page load timed out (CDN slow?). Trying to continue...");
        }
        
        const hasSeek = await page.evaluate(() => typeof window.seek === 'function');
        log(hasSeek ? "✅ Animation Controller (window.seek) found!" : "⚠️ No window.seek() found. Rendering in real-time (may be slow).");

        for (let i = 0; i < totalFrames; i++) {
            if (!activeJob) throw new Error("Cancelled by user"); // Stop if cancelled
            
            const t0 = Date.now(); // Start timer
            
            if (hasSeek) await page.evaluate((t) => window.seek(t), i / 30);
            const framePath = path.join(framesDir, `frame_${String(i).padStart(4, '0')}.png`);
            await page.screenshot({ path: framePath });
            
            const ms = Date.now() - t0; // Stop timer
            
            // Send a preview image every 15 frames (0.5 seconds) so the user can see it
            if (i % 15 === 0) {
                const b64 = fs.readFileSync(framePath).toString('base64');
                preview(b64);
            }
            
            log(`🎞️ Frame ${i + 1} / ${totalFrames} took ${ms}ms`);
            
            if (!hasSeek) await new Promise(r => setTimeout(r, 1000/30));
        }
        
        await browser.close();
        activeJob.browser = null;
        
        log("🎬 4/5 Stitching video with FFmpeg...");
        await new Promise((resolve, reject) => {
            const ff = spawn('ffmpeg', ['-y', '-framerate', '30', '-i', `${framesDir}/frame_%04d.png`, '-i', audioPath, '-vf', `ass=${assPath}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', outPath]);
            activeJob.ffmpeg = ff;
            ff.on('close', (code) => code === 0 ? resolve() : reject(new Error('Video stitching failed')));
        });
        
        log("📦 5/5 Finalizing...");
        const videoB64 = fs.readFileSync(outPath).toString('base64');
        send({ type: 'done', video: videoB64 });
        
        fs.rmSync(workDir, { recursive: true, force: true });
        activeJob = null;
        res.end();
    } catch (err) {
        console.error(err);
        log(`❌ Error: ${err.message}`);
        try { activeJob?.browser?.close(); } catch(e){}
        try { activeJob?.ffmpeg?.kill(); } catch(e){}
        activeJob = null;
        fs.rmSync(workDir, { recursive: true, force: true });
        res.end();
    }
});

app.listen(3000, () => console.log('✅ Server running at http://localhost:3000'));
