const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');
const puppeteer = require('puppeteer-core');

// --- Auto-discover SPEKO_API_KEY ---
function findSpekoKey() {
    if (process.env.SPEKO_API_KEY) return process.env.SPEKO_API_KEY;
    const paths = [
        path.join(os.homedir(), '.config', 'speko', 'credentials.json'),
        path.join(os.homedir(), '.speko_key')
    ];
    for (const p of paths) {
        try {
            const content = fs.readFileSync(p, 'utf8');
            if (p.endsWith('.json')) {
                const c = JSON.parse(content);
                if (c.api_key) return c.api_key;
                if (c.SPEKO_API_KEY) return c.SPEKO_API_KEY;
            } else {
                if (content.trim()) return content.trim();
            }
        } catch (e) {}
    }
    const profiles = ['.bashrc', '.zshrc', '.profile', '.env'];
    for (const p of profiles) {
        try {
            const content = fs.readFileSync(path.join(os.homedir(), p), 'utf8');
            const match = content.match(/SPEKO_API_KEY=["']?([^"'\s]+)["']?/);
            if (match) return match[1];
        } catch (e) {}
    }
    return null;
}

const SPEKO_API_KEY = findSpekoKey();
if (!SPEKO_API_KEY) {
    console.error("❌ ERROR: Could not find SPEKO_API_KEY. Please set it in your environment.");
    process.exit(1);
}

// Find Chromium
let CHROME_PATH = '/data/data/com.termux/files/usr/bin/chromium';
try {
    CHROME_PATH = execSync('which chromium || which chromium-browser').toString().trim();
} catch (e) {}

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.static('public'));

// Helper to generate ASS subtitles
function generateASS(text, duration, width, height) {
    const words = text.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return '';
    const chunks = [];
    for (let i = 0; i < words.length; i += 4) chunks.push(words.slice(i, i + 4));

    const header = `[Script Info]\nScriptType: v4.00+\nPlayResX: ${width}\nPlayResY: ${height}\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,sans-serif,70,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,2,60,60,300,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`;
    let events = '';
    const step = duration / chunks.length;
    const fmt = (sec) => {
        const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
        return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.00`;
    };
    chunks.forEach((c, i) => {
        events += `Dialogue: 0,${fmt(i * step)},${fmt((i + 1) * step)},Default,,0,0,0,,${c.join(' ')}\n`;
    });
    return header + events;
}

app.post('/api/render', async (req, res) => {
    const { html, captions } = req.body;
    if (!html || !captions) return res.status(400).json({ error: 'Missing HTML or captions' });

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
        // 1. Speko Voice
        const ttsRes = await fetch('https://api.speko.dev/v1/synthesize', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${SPEKO_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: captions, intent: { language: "en-US" }, voice: "google:Puck", speed: 1.0 })
        });
        if (!ttsRes.ok) throw new Error(`Speko API failed: ${ttsRes.status}`);
        fs.writeFileSync(rawAudioPath, Buffer.from(await ttsRes.arrayBuffer()));

        // 2. Audio Conversion
        execSync(`ffmpeg -y -f s16le -ar 24000 -ac 1 -i "${rawAudioPath}" -c:a aac -b:a 192k "${audioPath}"`);
        const duration = parseFloat(execSync(`ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "${audioPath}"`).toString().trim());
        const totalFrames = Math.ceil(duration * 30);
        
        // 3. Captions
        fs.writeFileSync(assPath, generateASS(captions, duration, 1080, 1920));

        // 4. Chromium Recording
        const browser = await puppeteer.launch({ executablePath: CHROME_PATH, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
        const page = await browser.newPage();
        await page.setViewport({ width: 1080, height: 1920 });
        await page.goto(`file://${htmlPath}`, { waitUntil: 'domcontentloaded', timeout: 0 });

        const hasSeek = await page.evaluate(() => typeof window.seek === 'function');

        for (let i = 0; i < totalFrames; i++) {
            if (hasSeek) await page.evaluate((t) => window.seek(t), i / 30);
            await page.screenshot({ path: path.join(framesDir, `frame_${String(i).padStart(4, '0')}.png`) });
            if (!hasSeek) await new Promise(r => setTimeout(r, 1000/30));
        }
        await browser.close();

        // 5. FFmpeg Stitch
        execSync(`ffmpeg -y -framerate 30 -i "${framesDir}/frame_%04d.png" -i "${audioPath}" -vf "ass=${assPath}" -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest "${outPath}"`);

        res.sendFile(outPath, () => fs.rmSync(workDir, { recursive: true, force: true }));
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
        fs.rmSync(workDir, { recursive: true, force: true });
    }
});

app.listen(3000, () => console.log('✅ Server running at http://localhost:3000'));
