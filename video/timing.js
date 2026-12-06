// Scene lengths in seconds. This is the only place to change pacing: every animation inside a
// scene is placed as a fraction of its scene, so a new number here re-times the whole scene.
// `node sync-voice.mjs` overwrites the `seconds` values from the recorded voiceover takes.
window.FPS = 30;
window.SCENES = [
  { id: "problem", label: "პრობლემა", seconds: 13.5 },
  { id: "demo", label: "გადაწყვეტა · დემო", seconds: 15.5 },
  { id: "kb", label: "ცოდნის ბაზა", seconds: 13 },
  { id: "retrieval", label: "ძებნა", seconds: 8 },
  { id: "ranking", label: "RANKING ENGINE", seconds: 12.5 },
  { id: "safety", label: "უსაფრთხოება", seconds: 12 },
  { id: "mcp", label: "MCP სერვერი", seconds: 6.5 },
  { id: "personas", label: "ხასიათები", seconds: 8.5 },
  { id: "stack", label: "ტექნოლოგიები", seconds: 7.5 },
  { id: "outro", label: "SHITOKAI", seconds: 5.5 },
];
