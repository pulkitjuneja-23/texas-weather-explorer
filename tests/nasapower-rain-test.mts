/**
 * Tests for the NASA POWER rainfall correction.
 *
 * NASA served every rainfall value multiplied by 24 whenever a request reached
 * the newest month (found 2026-10-25). The correction must fire on exactly that
 * and on nothing else: dividing a real series by 24 would be as wrong as the
 * fault it is undoing.
 *
 * Run all tests: npm test
 */
import { undoRainInflation } from "../lib/sources/nasapower.ts";

let failures = 0;
function check(name: string, got: unknown, want: unknown) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}`);
  if (!ok) console.log(`        got  ${g}\n        want ${w}`);
}

// Real values from the NASA POWER cell at 31.75, -97.1875, September 2026,
// asked for on their own (correct), padded with dry days and nulls.
const real = [0.03, 0.26, 4.18, 1.68, 0.17, 0.15, 0.09, 4.58, 0.37, 0.14, 0.16, 0.01, 0.03,
  2.21, 2.41, 1.5, 1.03, 0.04, 0.32, 0.13, 6.3, 20.69, 3.62, 3.31];
const series = (vals: number[]) => [
  ...vals.map((precip) => ({ precip })),
  { precip: 0 },
  { precip: null },
];

{
  const rows = series(real.map((v) => Math.round(v * 24 * 100) / 100));
  check("inflated series is detected", undoRainInflation(rows), true);
  check("and divided back to the real values", rows.slice(0, real.length).map((r) => r.precip), real);
  check("dry day stays 0, missing stays null", rows.slice(-2).map((r) => r.precip), [0, null]);
}
{
  const rows = series(real);
  check("a real series is left alone", undoRainInflation(rows), false);
  check("and keeps its values", rows.slice(0, real.length).map((r) => r.precip), real);
}
{
  // The exact figures seen on the live site: 496.56 is 20.69 x 24.
  const seen = [496.56, 86.88, 79.44, 3123.12, 1827.36, 619.68, 584.4, 140.88, 0.72, 1.44,
    18.24, 19.68, 152.64, 4.08, 100.32, 40.32, 6.24, 109.92, 8.88, 53.04, 57.84, 36];
  const rows = series(seen);
  check("the live-site values are detected", undoRainInflation(rows), true);
  check("496.56 becomes 20.69", rows[0].precip, 20.69);
}
{
  // Too few wet days to tell: leave it rather than guess.
  const rows = series([4.8, 2.4]);
  check("two wet days are not enough to judge", undoRainInflation(rows), false);
}
{
  // One genuine value off the 0.24 grid means the series is real.
  const rows = series([...real.map((v) => Math.round(v * 24 * 100) / 100), 1.03]);
  check("one value off the grid blocks the correction", undoRainInflation(rows), false);
}

if (failures) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall passed");
