// Renders the explainer (video only) frame by frame with the installed Chrome, piping frames to ffmpeg.
//   node render.mjs                 -> out/explainer.mp4
//   node render.mjs --stills 3,20   -> out/still_3.png, out/still_20.png (seconds), no video
import puppeteer from "puppeteer-core";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CHROME, FFMPEG } from "./tools.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url)), out = path.join(dir, "out");
fs.mkdirSync(out, { recursive: true });
const SFX = process.argv.includes("--slow") ? "_slow" : ""; // --slow renders the calmer cut
const stillsAt = process.argv.includes("--stills") ? process.argv[process.argv.indexOf("--stills") + 1].split(",").map(Number) : null;

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--hide-scrollbars", "--force-color-profile=srgb", "--allow-file-access-from-files"] });
const page = await browser.newPage();
await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
await page.goto(pathToFileURL(path.join(dir, "index.html")).href + "?render=1" + (SFX ? "&v=slow" : ""));
await page.evaluate(() => document.fonts.ready);
const { duration, fps, cues } = await page.evaluate(() => ({ duration: window.DURATION, fps: window.FPS, cues: window.CUES }));

if (stillsAt) {
  for (const t of stillsAt) { await page.evaluate((x) => window.seek(x), t); await page.screenshot({ path: path.join(out, `still${SFX}_${t}.png`) }); }
  await browser.close(); console.log("stills:", stillsAt.join(", ")); process.exit(0);
}

const file = path.join(out, `explainer${SFX}.mp4`), frames = Math.round(duration * fps);
const ff = spawn(FFMPEG, ["-y", "-v", "error", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "mjpeg", "-i", "-",
  "-c:v", "libx264", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p", "-movflags", "+faststart", file], { stdio: ["pipe", "inherit", "inherit"] });
const started = Date.now();
for (let f = 0; f < frames; f++) {
  await page.evaluate((x) => window.seek(x), f / fps);
  const jpg = await page.screenshot({ type: "jpeg", quality: 95 });
  if (!ff.stdin.write(jpg)) await new Promise((r) => ff.stdin.once("drain", r));
  if (f % 300 === 0) console.log(`frame ${f}/${frames}  ${((Date.now() - started) / 1000).toFixed(0)}s`);
}
ff.stdin.end();
await new Promise((r) => ff.on("close", r));
await browser.close();
fs.writeFileSync(path.join(out, `explainer${SFX}.json`), JSON.stringify({ duration, fps, cues }, null, 1));
console.log(`wrote ${file}  ${duration.toFixed(1)} s, ${frames} frames`);
