// Fits scene lengths to the recorded voiceover.
//   node sync-voice.mjs <takesDir>   then:  npm run build && node assemble.mjs --voice <takesDir>
// take_1.webm belongs to the first explainer scene, take_2 to the second, and so on (take_0 is the intro).
// A take file is as long as its slot, so the real speech length is measured: the start of the last silence.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FFMPEG } from "./tools.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url)), takes = process.argv[2];
if (!takes) { console.error("usage: node sync-voice.mjs <takesDir>"); process.exit(1); }
const TAIL = 0.7, MIN = 4, BUDGET = 106.5; // breath after speech; shortest scene; explainer seconds that keep the total under 2:00
const file = path.join(dir, process.argv.includes("--slow") ? "timing.slow.js" : "timing.js");
let src = fs.readFileSync(file, "utf8"), i = 0, sum = 0;
src = src.replace(/(id: "(\w+)".*?seconds: )([\d.]+)/g, (m, head, id, old) => {
  i += 1;
  const take = path.join(takes, `take_${i}.webm`);
  let seconds = +old;
  if (fs.existsSync(take)) {
    const log = spawnSync(FFMPEG, ["-v", "info", "-i", take, "-af", "silencedetect=noise=-35dB:d=0.4", "-f", "null", "-"], { encoding: "utf8" }).stderr;
    const dur = /time=(\d+):(\d+):([\d.]+)/g, sil = [...log.matchAll(/silence_start: ([\d.]+)/g)].map((x) => +x[1]), ends = [...log.matchAll(/silence_end: ([\d.]+)/g)].map((x) => +x[1]);
    let d = 0; for (const x of log.matchAll(dur)) d = +x[1] * 3600 + +x[2] * 60 + +x[3];
    const speechEnd = sil.length > ends.length ? sil[sil.length - 1] : d; // trailing silence has a start and no end
    seconds = Math.max(MIN, +(0.25 + speechEnd + TAIL).toFixed(1));
    console.log(`${id.padEnd(10)} speech ends ${speechEnd.toFixed(1)} s -> scene ${seconds} s (was ${old})`);
  } else console.log(`${id.padEnd(10)} no take, kept ${old} s`);
  sum += seconds;
  return head + seconds;
});
fs.writeFileSync(file, src);
console.log(`explainer ${sum.toFixed(1)} s, with intro ${(sum + 12.6).toFixed(1)} s`);
if (sum > BUDGET) { console.error(`over budget by ${(sum - BUDGET).toFixed(1)} s: re-record the longest takes faster or cut words`); process.exit(1); }
