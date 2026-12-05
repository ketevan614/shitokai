// Thin SVG outline of a car body type with a soft damage highlight.
// Used wherever a car photo would normally sit (placeholder art).

interface Props {
  body: "Sedan" | "Hatchback" | "SUV";
  damage?: "Front" | "Rear" | "Side L" | "Side R" | "Minor" | "Rollover" | "Hail";
  width?: number;
  height?: number;
}

const OUTLINE: Record<string, string> = {
  Sedan:     "M8 36 L20 20 L54 20 L68 28 L88 28 L88 40 L80 40 Q78 46 72 46 Q66 46 64 40 L28 40 Q26 46 20 46 Q14 46 12 40 L8 40 Z",
  Hatchback: "M8 36 L20 20 L58 20 L62 24 L88 32 L88 40 L80 40 Q78 46 72 46 Q66 46 64 40 L28 40 Q26 46 20 46 Q14 46 12 40 L8 40 Z",
  SUV:       "M6 36 L18 18 L58 18 L72 26 L90 28 L90 42 L82 42 Q80 48 74 48 Q68 48 66 42 L26 42 Q24 48 18 48 Q12 48 10 42 L6 42 Z",
};

export function CarArt({ body, damage, width = 96, height = 56 }: Props) {
  const d = OUTLINE[body] ?? OUTLINE.Sedan;
  const highlight = (() => {
    switch (damage) {
      case "Front":    return <rect x="68" y="22" width="20" height="14" rx="2" fill="currentColor" opacity="0.18" />;
      case "Rear":     return <rect x="6"  y="22" width="18" height="14" rx="2" fill="currentColor" opacity="0.18" />;
      case "Side L":   return <rect x="24" y="30" width="44" height="6"  rx="2" fill="currentColor" opacity="0.18" />;
      case "Side R":   return <rect x="24" y="30" width="44" height="6"  rx="2" fill="currentColor" opacity="0.18" />;
      case "Rollover": return <rect x="24" y="22" width="44" height="18" rx="3" fill="currentColor" opacity="0.14" />;
      case "Hail":
        return (
          <g opacity="0.3">
            {Array.from({ length: 12 }).map((_, i) => (
              <circle key={i} cx={22 + i * 5} cy={24 + (i % 2 ? 2 : -2)} r="1.3" fill="currentColor" />
            ))}
          </g>
        );
      default: return null;
    }
  })();

  return (
    <svg viewBox="0 0 96 56" width={width} height={height} aria-hidden>
      {highlight}
      <path d={d} fill="none" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.1" />
      <circle cx="22" cy="46" r="5" fill="none" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.1" />
      <circle cx="72" cy="46" r="5" fill="none" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.1" />
    </svg>
  );
}
