// Chunkier, softer icons: stroke-width 2, rounded joins, filled accents where
// it makes sense. One component per icon, uniform 22x22 viewBox so the shapes
// have more presence than hairlines.

const common = {
  viewBox: "0 0 22 22",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

export function IconHistory() {
  return (
    <svg width="20" height="20" {...common}>
      <path d="M4 8a7 7 0 1 1-1 4" />
      <path d="M4 3v5h5" />
      <path d="M11 7v4.5l3 2" />
    </svg>
  );
}
export function IconPlus() {
  return (
    <svg width="20" height="20" {...common} strokeWidth={2.1}>
      <path d="M11 4v14M4 11h14" />
    </svg>
  );
}
export function IconChat() {
  return (
    <svg width="20" height="20" {...common}>
      <path d="M4 6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-5l-4 3v-3H6a2 2 0 0 1-2-2z" />
    </svg>
  );
}
export function IconAgents() {
  return (
    <svg width="20" height="20" {...common}>
      <circle cx="8" cy="9" r="3" />
      <circle cx="15" cy="8.5" r="2.4" />
      <path d="M3 17c.6-3 3-4.5 5-4.5s4.4 1.5 5 4.5" />
      <path d="M13 15c.5-1.8 2-2.6 3.3-2.6s2.6 1 3 2.6" />
    </svg>
  );
}
export function IconActivity() {
  return (
    <svg width="20" height="20" {...common}>
      <path d="M3 13h4l2.3-7.5 3 14 2.3-6.5h4.4" />
    </svg>
  );
}
export function IconCatalogue() {
  return (
    <svg width="20" height="20" {...common}>
      <rect x="3" y="3.5" width="7" height="7" rx="1.6" />
      <rect x="12" y="3.5" width="7" height="7" rx="1.6" />
      <rect x="3" y="12.5" width="7" height="5" rx="1.6" />
      <rect x="12" y="12.5" width="7" height="5" rx="1.6" />
    </svg>
  );
}
export function IconSettings() {
  return (
    <svg width="20" height="20" {...common}>
      <circle cx="11" cy="11" r="2.4" />
      <path d="M11 2.5v2M11 17.5v2M2.5 11h2M17.5 11h2M5 5l1.5 1.5M15.5 15.5l1.5 1.5M5 17l1.5-1.5M15.5 6.5l1.5-1.5" />
    </svg>
  );
}
export function IconBell() {
  return (
    <svg width="20" height="20" {...common}>
      <path d="M5.5 9a5.5 5.5 0 0 1 11 0c0 4.5 2 5.5 2 5.5H3.5s2-1 2-5.5z" />
      <path d="M9 17.5a2 2 0 0 0 4 0" />
    </svg>
  );
}
export function IconSend() {
  return (
    <svg width="18" height="18" {...common} strokeWidth={2.1}>
      <path d="M3 11l15-7.5-6.5 17-2.5-7.5-6-2z" />
    </svg>
  );
}
export function IconClose() {
  return (
    <svg width="14" height="14" {...common} strokeWidth={2.1}>
      <path d="M4 4l14 14M18 4L4 18" />
    </svg>
  );
}
export function IconCheck() {
  return (
    <svg width="14" height="14" {...common} strokeWidth={2.3}>
      <path d="M3 11l5 5 10-11" />
    </svg>
  );
}
export function IconAdd() {
  return (
    <svg width="14" height="14" {...common} strokeWidth={2.2}>
      <path d="M11 4v14M4 11h14" />
    </svg>
  );
}
