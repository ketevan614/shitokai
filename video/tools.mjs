// Where Chrome and ffmpeg live on this machine. Override with the CHROME / FFMPEG environment variables.
import fs from "node:fs";
import path from "node:path";

const first = (list) => list.find((p) => p && fs.existsSync(p));
const winget = path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Packages");
const ffDirs = fs.existsSync(winget)
  ? fs.readdirSync(winget).filter((d) => /ffmpeg/i.test(d)).flatMap((d) => fs.readdirSync(path.join(winget, d)).map((v) => path.join(winget, d, v, "bin")))
  : [];
export const CHROME = first([process.env.CHROME, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe"]);
export const FFMPEG = process.env.FFMPEG || first(ffDirs.map((d) => path.join(d, "ffmpeg.exe"))) || "ffmpeg";
if (!CHROME) throw new Error("Chrome not found: set CHROME to chrome.exe");
