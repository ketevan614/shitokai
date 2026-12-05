// Seller descriptions of the extra mock-auction lots (LOT-0013 onward), keyed by lot id.
// The agent API never returns seller text (it is untrusted), so the Desk keeps its own copy.
// English source text; data/lots.ts translates it to Georgian and strips injection attempts.
// Keep in sync with apps/agent/src/autobroker/auction/fixtures/lots.json.

export const EXTRA_SELLER_DESCRIPTIONS: Record<string, string> = {
  "LOT-0013": "Starts. Keys present. Front bumper and hood damaged. Front airbags deployed.",
  "LOT-0014": "Runs and drives. Keys present. Rear bumper and trunk lid damaged. No airbags deployed.",
  "LOT-0015": "Runs and drives. Keys present. Right doors damaged. Side airbag deployed.",
  "LOT-0016": "Runs and drives. Keys present. Dents on right rear door and fender.",
  "LOT-0017": "Runs and drives. Keys present. Rear bumper and trunk lid damaged. No airbags deployed.",
  "LOT-0018": "Starts. Keys present. Front bumper, hood and both headlights damaged. Front airbags deployed.",
  "LOT-0019": "Does not start. Keys present. Water line above the seats. Flood vehicle.",
  "LOT-0020": "Does not start. Keys present. Roof crushed. All airbags deployed.",
  "LOT-0021": "Runs and drives. Keys present. Hail dents on hood, roof and trunk.",
  "LOT-0022": "Does not start. Keys present. Transmission failure reported. No body damage of note.",
  "LOT-0023": "Runs and drives. Keys present. Left doors damaged. Side airbag deployed.",
  "LOT-0024": "Runs and drives. Keys present. Left front door and fender damaged. No airbags deployed.",
  "LOT-0025": "Starts. Keys present. Rear bumper cracked, left taillight broken. No airbags deployed.",
  "LOT-0026": "Starts. Keys present. Front bumper, hood and both headlights damaged. Front airbags deployed.",
  "LOT-0027": "Runs and drives. Keys present. Body scratched and mirrors broken. Windows smashed.",
  "LOT-0028": "Does not start. Keys present. Engine bay fire damage. Wiring burned.",
  "LOT-0029": "Runs and drives. Keys present. Front bumper and hood damaged. No airbags deployed.",
  "LOT-0030": "Runs and drives. Keys present. Rear bumper and trunk lid damaged.",
  "LOT-0031": "Runs and drives. Keys present. Right doors damaged. Side airbag deployed.",
  "LOT-0032": "Runs and drives. Keys present. Hail dents on hood, roof and trunk.",
  "LOT-0033": "Runs and drives. Keys present. Dents on left front door and fender.",
  "LOT-0034": "Starts. Keys present. Right front door and fender damaged. Side airbag deployed.",
  "LOT-0035": "Runs and drives. Keys present. Rear bumper cracked, left taillight broken. No airbags deployed.",
  "LOT-0036": "Starts. Keys present. Front bumper, hood and both headlights damaged. Front airbags deployed.",
  "LOT-0037": "Does not start. Keys present. Hybrid battery fault. No body damage of note.",
  "LOT-0038": "Runs and drives. Keys present. Dents on right front door and fender.",
  "LOT-0039": "Runs and drives. Keys present. Rear bumper and trunk lid damaged.",
  "LOT-0040": "Runs and drives. Keys present. Hail dents on hood, roof and trunk.",
  "LOT-0041": "Starts. Keys present. Front bumper and hood damaged. Front airbags deployed.",
  "LOT-0042": "Does not start. Keys present. Engine bay fire damage. Wiring burned.",
  "LOT-0043": "Does not start. Keys present. Water line above the seats. Flood vehicle.",
};
