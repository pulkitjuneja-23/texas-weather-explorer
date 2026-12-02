/**
 * Tests for turning the National Weather Service forecast grid into days.
 *
 * The grid issues each number for its own time interval ("start/PT6H"), in
 * UTC. A day in Texas is not a day in UTC, a six-hour rain amount can straddle
 * midnight, and a night's low belongs to the morning it ends on. Each of those
 * is easy to get subtly wrong, and wrong here moves rain onto the wrong day.
 *
 * Run all tests: npm test
 */
import { gridToDaily, durationHours } from "../lib/sources/nws.ts";

let failures = 0;
function check(name: string, got: unknown, want: unknown) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}`);
  if (!ok) console.log(`        got  ${g}\n        want ${w}`);
}
const round = (x: number | null) => (x === null ? null : Math.round(x * 1000) / 1000);
const TZ = "America/Chicago";

check("duration PT6H", durationHours("PT6H"), 6);
check("duration P1DT12H", durationHours("P1DT12H"), 36);
check("duration P7DT15H", durationHours("P7DT15H"), 183);
check("duration PT90M rounds to whole hours", durationHours("PT90M"), 2);

// --- Rain split across midnight, the low on the morning, the high on its day ---
// Central Standard Time is UTC-6, so local midnight on 1 Dec is 06:00 UTC.
{
  const days = gridToDaily(
    {
      maxTemperature: { uom: "wmoUnit:degC", values: [{ validTime: "2026-12-01T13:00:00+00:00/PT13H", value: 20 }] },
      minTemperature: { uom: "wmoUnit:degC", values: [{ validTime: "2026-12-02T01:00:00+00:00/PT14H", value: 5 }] },
      quantitativePrecipitation: {
        uom: "wmoUnit:mm",
        values: [
          { validTime: "2026-12-01T06:00:00+00:00/PT21H", value: 0 },
          // 9 PM on 1 Dec to 3 AM on 2 Dec, local: half each side of midnight.
          { validTime: "2026-12-02T03:00:00+00:00/PT6H", value: 6 },
          { validTime: "2026-12-02T09:00:00+00:00/PT45H", value: 0 },
          // Five hours of 4 Dec: a partial last day, to be dropped.
          { validTime: "2026-12-04T06:00:00+00:00/PT5H", value: 1 },
        ],
      },
      probabilityOfPrecipitation: {
        uom: "wmoUnit:percent",
        values: [
          { validTime: "2026-12-02T03:00:00+00:00/PT6H", value: 70 },
          { validTime: "2026-12-02T09:00:00+00:00/PT6H", value: 40 },
        ],
      },
    },
    TZ
  );
  check("three whole days kept, partial last day dropped", days.map((d) => d.date), ["2026-12-01", "2026-12-02", "2026-12-03"]);
  check("rain split 3 mm / 3 mm across midnight", days.map((d) => round(d.qpfMm)), [3, 3, 0]);
  check("every kept day fully covered", days.map((d) => d.hoursCovered), [24, 24, 24]);
  check("high on the day it starts", days.map((d) => d.tmaxC), [20, null, null]);
  check("night's low on the morning it ends", days.map((d) => d.tminC), [null, 5, null]);
  check("chance of rain is the day's highest", days.map((d) => d.pop), [70, 70, null]);
}

// --- Today is partial and kept: it is "the rest of today" ---
{
  const days = gridToDaily(
    {
      quantitativePrecipitation: {
        values: [
          { validTime: "2026-12-01T15:00:00+00:00/PT15H", value: 1.5 }, // 9 AM to midnight
          { validTime: "2026-12-02T06:00:00+00:00/PT24H", value: 0 },
        ],
      },
    },
    TZ
  );
  check("partial first day kept", days.map((d) => [d.date, d.hoursCovered]), [["2026-12-01", 15], ["2026-12-02", 24]]);
}

// --- Spring forward: 14 March 2027 has only 23 hours in Texas ---
// Local midnight on the 14th is 06:00 UTC (CST); on the 15th it is 05:00 UTC (CDT).
{
  const days = gridToDaily(
    {
      quantitativePrecipitation: {
        values: [
          { validTime: "2027-03-14T06:00:00+00:00/PT23H", value: 23 },
          { validTime: "2027-03-15T05:00:00+00:00/PT24H", value: 0 },
          { validTime: "2027-03-16T05:00:00+00:00/PT2H", value: 0 },
        ],
      },
    },
    TZ
  );
  check("23-hour day counts as whole", days.map((d) => [d.date, d.hoursCovered, round(d.qpfMm)]), [
    ["2027-03-14", 23, 23],
    ["2027-03-15", 24, 0],
  ]);
}

// --- Fall back: 1 November 2026 has 25 hours ---
{
  const days = gridToDaily(
    {
      quantitativePrecipitation: {
        values: [
          { validTime: "2026-11-01T05:00:00+00:00/PT25H", value: 25 },
          { validTime: "2026-11-02T06:00:00+00:00/PT24H", value: 0 },
        ],
      },
    },
    TZ
  );
  check("25-hour day holds all its rain", days.map((d) => [d.date, d.hoursCovered, round(d.qpfMm)]), [
    ["2026-11-01", 25, 25],
    ["2026-11-02", 24, 0],
  ]);
}

// --- Missing values are skipped, never read as zero ---
{
  const days = gridToDaily(
    {
      maxTemperature: { values: [{ validTime: "2026-12-01T13:00:00+00:00/PT13H", value: null }] },
      quantitativePrecipitation: { values: [{ validTime: "2026-12-01T06:00:00+00:00/PT24H", value: 2 }] },
    },
    TZ
  );
  check("null high stays null", days.map((d) => d.tmaxC), [null]);
}

if (failures) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall passed");
