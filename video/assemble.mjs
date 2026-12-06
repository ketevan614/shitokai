// Joins the team intro and the rendered explainer into the final 9:16 video.
//   node assemble.mjs                    -> out/shitokai_demo.mp4 (intro sound, then silence) + out/cues.json
//   node assemble.mjs --voice <takesDir> -> same, with the recorded takes mixed in (take_1 = first explainer scene)
// The landscape intro sits on a blurred copy of itself; a short slide + whoosh hands over to the explainer.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FFMPEG } from "./tools.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url)), out = path.join(dir, "out");
const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const INTRO = arg("--intro", process.env.INTRO || path.join(dir, "assets", "intro.mp4"));
const WHOOSH = arg("--whoosh", path.join(dir, "assets", "whoosh.mp3"));
const INTRO_END = 13.1;   // the intro's own fade to black starts here, so it is cut
const XFADE = 0.5;        // length of the handover
const VOICE_LEAD = 0.25;  // a take starts this long after its scene starts

const meta = JSON.parse(fs.readFileSync(path.join(out, "explainer.json"), "utf8"));
const offset = INTRO_END - XFADE, total = offset + meta.duration;
const starts = [0, ...meta.cues].map((c) => +(offset + c + VOICE_LEAD).toFixed(3));
fs.writeFileSync(path.join(out, "cues.json"), JSON.stringify(starts));

const voiceDir = arg("--voice", null);
const takes = voiceDir ? starts.map((at, i) => ({ at, file: path.join(voiceDir, `take_${i + 1}.webm`) })).filter((t) => fs.existsSync(t.file)) : [];
const inputs = ["-i", INTRO, "-i", path.join(out, "explainer.mp4"), "-i", WHOOSH, ...takes.flatMap((t) => ["-i", t.file])];
const ms = (s) => Math.round(s * 1000);
const filter = [
  `[0:v]trim=0:${INTRO_END},setpts=PTS-STARTPTS,fps=${meta.fps},split[a][b]`,
  `[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,gblur=sigma=9,scale=1080:1920,eq=brightness=-0.22:saturation=0.8[bg]`,
  `[b]scale=1080:-2[fg]`,
  `[bg][fg]overlay=0:(H-h)/2,format=yuv420p,setsar=1,settb=AVTB[iv]`,
  `[1:v]fps=${meta.fps},format=yuv420p,setsar=1,settb=AVTB[ev]`,
  `[iv][ev]xfade=transition=slideup:duration=${XFADE}:offset=${offset}[v]`,
  `[0:a]atrim=0:${INTRO_END},asetpts=PTS-STARTPTS,afade=t=out:st=${INTRO_END - 0.45}:d=0.45,aresample=48000,apad=whole_dur=${total}[ia]`,
  `[2:a]aresample=48000,volume=0.55,adelay=${ms(offset - 0.15)}:all=1[w]`,
  ...takes.map((t, i) => `[${i + 3}:a]aresample=48000,highpass=f=70,adelay=${ms(t.at)}:all=1[t${i}]`),
  `[ia][w]${takes.map((_, i) => `[t${i}]`).join("")}amix=inputs=${2 + takes.length}:normalize=0:duration=first,alimiter=limit=0.95[au]`,
].join(";");
const file = path.join(out, takes.length ? "shitokai_demo_voiced.mp4" : "shitokai_demo.mp4");
execFileSync(FFMPEG, ["-y", "-v", "error", ...inputs, "-filter_complex", filter, "-map", "[v]", "-map", "[au]", "-t", String(total),
  "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", file], { stdio: "inherit" });
const mmss = `${Math.floor(total / 60)}:${(total % 60).toFixed(1).padStart(4, "0")}`;
console.log(`wrote ${file}\nruntime ${mmss} (${total.toFixed(1)} s)  takes mixed: ${takes.length}`);
if (total >= 120) { console.error("OVER 2:00: shorten scenes in timing.js"); process.exit(1); }
