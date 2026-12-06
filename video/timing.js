// Scene lengths in seconds. This is the only place to change pacing: every animation inside a
// scene is placed as a fraction of its scene, so a new number here re-times the whole scene.
// `node sync-voice.mjs` overwrites the `seconds` values from the recorded voiceover takes.
window.FPS = 30;
window.SCENES = [
  { id: "problem", label: "პრობლემა", seconds: 10 },
  { id: "demo", label: "გადაწყვეტა · დემო", seconds: 15 },
  { id: "kb", label: "ცოდნის ბაზა", seconds: 9.5 },
  { id: "retrieval", label: "ძებნა", seconds: 11 },
  { id: "ranking", label: "RANKING ENGINE", seconds: 12 },
  { id: "safety", label: "უსაფრთხოება", seconds: 12 },
  { id: "mcp", label: "MCP სერვერი", seconds: 9 },
  { id: "personas", label: "ხასიათები", seconds: 10.5 },
  { id: "stack", label: "ტექნოლოგიები", seconds: 7.5 },
  { id: "outro", label: "SHITOKAI", seconds: 5.5 },
];
