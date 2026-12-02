/**
 * Monthly backup of the visitor log: the `visits` and `events` tables, saved
 * as one CSV file per table per month in Visitor_log_monthly/ in the project
 * folder.
 *
 * WHY THIS EXISTS. Supabase's free plan keeps no backups. The weather cache
 * beside these tables can be rebuilt from upstream at any time; these rows
 * cannot, because each one records something that happened once. Three weeks
 * of visits were already lost in September 2026 to a setup slip, and this is
 * the only other copy.
 *
 * NEVER COMMIT THE OUTPUT. Visitor_log_monthly/ is gitignored: the repository
 * is public, and every row carries the random code kept in a visitor's
 * browser.
 *
 * THE RULES, each there to protect the backup rather than the database:
 *
 *  - Months are Central-time months, as on /insights, so a visit at 8 PM on
 *    31 October in Texas is October's even though it is November in UTC.
 *  - A FINISHED month is written once, to `<month>_<table>.csv`. It is
 *    rewritten only if the database now holds MORE of that month's rows than
 *    the file. Never with fewer: a run after the database was emptied, or
 *    after a bad query, must not overwrite the only surviving copy with
 *    nothing. A shortfall is reported in the log instead.
 *  - The month IN PROGRESS goes to `<month>_<table>_so-far.csv`, refreshed on
 *    each run under the same never-fewer rule, and removed once that month's
 *    finished file exists and holds at least as many rows.
 *  - Files are written to a temporary name and renamed into place, so a run
 *    killed part-way can never leave a truncated file that later reads as the
 *    month's whole record.
 *  - EVERY RUN APPENDS ONE LINE TO export-log.txt, success or failure. A
 *    scheduled job that fails quietly is how September's visits were lost:
 *    the write side of the analytics was designed to be silent, so the backup
 *    must not be.
 *
 * Run by hand:   node scripts/export-visitor-log.mts
 * Test copy:     node scripts/export-visitor-log.mts --out <another folder>
 * Scheduled:     Windows Task Scheduler, "Texas Weather Explorer - visitor log
 *                backup", on the 1st of each month; it catches up on the next
 *                log-on when the laptop was off.
 *
 * Reads SUPABASE_URL and SUPABASE_SERVICE_KEY from .env.local. Read-only: it
 * never writes to the database.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { buildCsv, type CsvColumn, type CsvValue } from "../lib/export/csv.ts";
import { centralParts, formatCentral } from "../lib/format/central.ts";

const ROOT = resolve(import.meta.dirname, "..");
const outFlag = process.argv.indexOf("--out");
const OUT =
  outFlag > 0 && process.argv[outFlag + 1]
    ? resolve(process.argv[outFlag + 1])
    : join(ROOT, "Visitor_log_monthly");
const LOG = join(OUT, "export-log.txt");

type Row = Record<string, unknown> & { id: number; at: string };

/**
 * Column order for each table, as created by supabase/analytics.sql. Columns
 * added to a table later are not lost: anything the database returns that is
 * not listed here is appended after these, so the backup always holds every
 * column there is.
 */
const TABLES: Array<{ name: string; columns: string[] }> = [
  {
    name: "visits",
    columns: [
      "id", "at", "county_fips", "county_name", "source", "self", "visitor",
      "session", "screen", "hour", "weekday", "via", "referrer",
    ],
  },
  {
    name: "events",
    columns: ["id", "at", "kind", "label", "visitor", "session", "screen", "hour", "weekday", "self"],
  },
];

/** A setting from .env.local, minus a pasted byte-order mark and whitespace. */
function setting(name: string): string | undefined {
  let v = process.env[name]?.trim();
  // Code-point comparison, not a literal: a raw BOM is invisible in an editor.
  if (v && v.charCodeAt(0) === 0xfeff) v = v.slice(1).trim();
  return v || undefined;
}

function config(): { base: string; key: string } {
  const envFile = join(ROOT, ".env.local");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const url = setting("SUPABASE_URL");
  const key = setting("SUPABASE_SERVICE_KEY");
  if (!url || !key) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_KEY are not set (looked in .env.local)");
  }
  // The dashboard shows the address both with and without /rest/v1.
  return { base: `${url.replace(/\/+$/, "").replace(/\/rest\/v1$/, "")}/rest/v1`, key };
}

/**
 * Every row of a table, oldest first.
 *
 * Paged by id (`id > last`) rather than by offset, so it does not depend on
 * the server's page-size setting, and a row inserted mid-read cannot shift a
 * page boundary. The total is counted first and checked at the end: a backup
 * that silently stopped short would be worse than one that failed.
 */
async function readAll(base: string, key: string, table: string): Promise<Row[]> {
  const headers = { apikey: key, Authorization: `Bearer ${key}` };

  const head = await fetch(`${base}/${table}?select=id`, {
    method: "HEAD",
    headers: { ...headers, Prefer: "count=exact" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!head.ok) throw new Error(`${table}: the database answered ${head.status} to a count`);
  const expected = Number(head.headers.get("content-range")?.split("/")[1]);

  const rows: Row[] = [];
  let last = 0;
  for (;;) {
    const res = await fetch(`${base}/${table}?select=*&order=id.asc&id=gt.${last}&limit=1000`, {
      headers,
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      throw new Error(`${table}: the database answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const page = (await res.json()) as Row[];
    if (page.length === 0) break;
    rows.push(...page);
    last = page[page.length - 1].id;
  }

  if (Number.isFinite(expected) && rows.length < expected) {
    throw new Error(`${table}: read ${rows.length} rows but the database counts ${expected}`);
  }
  return rows;
}

function asCell(v: unknown): CsvValue {
  if (v === null || v === undefined) return null;
  if (typeof v === "number" || typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  return JSON.stringify(v);
}

/** Listed columns first, then any the table has gained since. */
function columnsFor(rows: Row[], preferred: string[]): Array<CsvColumn<Row>> {
  const present = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) present.add(k);
  const names = [
    ...preferred.filter((c) => present.has(c)),
    ...[...present].filter((c) => !preferred.includes(c)).sort(),
  ];
  const cols: Array<CsvColumn<Row>> = [];
  for (const name of names) {
    cols.push({ header: name, value: (r) => asCell(r[name]) });
    if (name === "at") {
      // `at` is kept exactly as stored (UTC); these two make it readable.
      cols.push({ header: "central_day", value: (r) => centralParts(Date.parse(r.at)).day });
      cols.push({ header: "central_time", value: (r) => formatCentral(r.at) });
    }
  }
  return cols;
}

/** How many data rows a file already holds, counted by distinct row id. */
function rowsInFile(path: string): number {
  const ids = new Set<string>();
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    // A data line starts with its id, then the stored UTC timestamp.
    const m = /^(\d+),\d{4}-\d{2}-\d{2}T/.exec(line);
    if (m) ids.add(m[1]);
  }
  return ids.size;
}

function writeAtomically(path: string, text: string): void {
  const tmp = `${path}.partial`;
  // Leading BOM: without it Excel on Windows misreads any non-ASCII text.
  writeFileSync(tmp, `﻿${text}`, "utf8");
  renameSync(tmp, path);
}

interface Tally {
  written: string[];
  kept: string[];
  removed: string[];
  warnings: string[];
}

/** One table, one month: apply the never-fewer rule. */
function saveMonth(
  table: string,
  month: string,
  inProgress: boolean,
  rows: Row[],
  cols: Array<CsvColumn<Row>>,
  t: Tally
): void {
  const name = inProgress ? `${month}_${table}_so-far.csv` : `${month}_${table}.csv`;
  const path = join(OUT, name);
  const have = existsSync(path) ? rowsInFile(path) : -1;

  if (have < 0 || rows.length > have) {
    writeAtomically(path, buildCsv(rows, cols));
    t.written.push(`${name} (${rows.length})`);
  } else {
    t.kept.push(name);
    if (rows.length < have) {
      t.warnings.push(
        `${name}: the database now holds only ${rows.length} rows for this month, the saved file ${have}. File kept.`
      );
    }
  }

  // A finished month replaces its "so far" file, but only once it holds at
  // least as many rows.
  if (!inProgress) {
    const soFar = join(OUT, `${month}_${table}_so-far.csv`);
    if (existsSync(soFar)) {
      if (rowsInFile(soFar) <= rowsInFile(path)) {
        unlinkSync(soFar);
        t.removed.push(`${month}_${table}_so-far.csv`);
      } else {
        t.warnings.push(`${month}_${table}_so-far.csv holds more rows than the finished file; both kept.`);
      }
    }
  }
}

const README = `VISITOR LOG BACKUP
==================

A copy of the website's visitor log, saved from the database once a month.
The database's free plan keeps no backups of its own, so these files are the
only other copy. KEEP THEM PRIVATE: they are deliberately left out of the
public GitHub repository.

THE FILES
  2026-10_visits.csv          every place looked up in October 2026
  2026-10_events.csv          what people used in October 2026
                              (panels, variables, crops, units, downloads)
  2026-12_visits_so-far.csv   the month still in progress; replaced each run,
                              and removed once the month's finished file exists
  export-log.txt              one line per run, including any that failed

Months are Texas (Central) time, as on the insights page. A finished month's
file is never replaced by one with fewer rows, so a problem in the database
cannot wipe out this copy.

THE COLUMNS
  id            row number in the database
  at            when it happened, in UTC, exactly as stored
  central_day   the same moment as a Central-time date
  central_time  the same moment, readable, e.g. "Oct 5, 2026, 8:14 PM CDT"
  county_name   county looked up (blank = outside Texas); the exact spot is
                never stored
  source        weather dataset selected at the time
  self          true = your own visit, marked with ?notme=1
  visitor       random code kept in one browser (not a person, not a name)
  session       random code for one sitting
  screen        phone, tablet or desktop, from the window width
  hour/weekday  the visitor's own clock (Sunday = 0)
  via           how the place was chosen: default, map, search, gps, coords
  referrer      website the visitor came from (site name only)
  kind/label    in events: what was used, e.g. panel = forecast

RUNNING IT
  Automatic: Windows Task Scheduler, "Texas Weather Explorer - visitor log
  backup", on the 1st of every month at 9 AM. If the laptop is off then, it
  runs the next time you log on.
  By hand: in the project folder, run   node scripts/export-visitor-log.mts
`;

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "README.txt"), README, "utf8");

  const { base, key } = config();
  const thisMonth = centralParts(Date.now()).month;
  const t: Tally = { written: [], kept: [], removed: [], warnings: [] };
  const counts: string[] = [];

  for (const table of TABLES) {
    const rows = await readAll(base, key, table.name);
    counts.push(`${table.name} ${rows.length.toLocaleString("en-US")}`);
    if (!rows.length) {
      t.warnings.push(`${table.name}: the database returned no rows at all; existing files left untouched.`);
      continue;
    }
    const cols = columnsFor(rows, table.columns);

    const byMonth = new Map<string, Row[]>();
    for (const r of rows) {
      const m = centralParts(Date.parse(r.at)).month;
      const list = byMonth.get(m);
      if (list) list.push(r);
      else byMonth.set(m, [r]);
    }
    for (const [month, monthRows] of [...byMonth].sort(([a], [b]) => (a < b ? -1 : 1))) {
      saveMonth(table.name, month, month === thisMonth, monthRows, cols, t);
    }

    // Saved rows the database no longer has: say so loudly.
    let saved = 0;
    for (const f of readdirSync(OUT)) {
      if (new RegExp(`^\\d{4}-\\d{2}_${table.name}\\.csv$`).test(f)) saved += rowsInFile(join(OUT, f));
    }
    const finishedInDb = rows.filter((r) => centralParts(Date.parse(r.at)).month < thisMonth).length;
    if (saved > finishedInDb) {
      t.warnings.push(
        `${table.name}: the saved files hold ${saved} rows from finished months, the database only ${finishedInDb}. Rows may have been deleted; the files are the surviving copy.`
      );
    }
  }

  const status = t.warnings.length ? "ok, WITH WARNINGS" : "ok";
  const line = [
    `${formatCentral(Date.now())}  ${status}`,
    `database: ${counts.join(", ")}`,
    `written ${t.written.length}, unchanged ${t.kept.length}, so-far removed ${t.removed.length}`,
    ...t.warnings.map((w) => `WARNING ${w}`),
  ].join("  |  ");
  appendFileSync(LOG, `${line}\r\n`, "utf8");

  console.log(line);
  for (const w of t.written) console.log(`  wrote   ${w}`);
  for (const r of t.removed) console.log(`  removed ${r}`);
  if (t.warnings.length) process.exitCode = 1;
}

main().catch((e: unknown) => {
  // fetch reports only "fetch failed"; the reason (no internet, DNS, timeout)
  // is on its cause.
  // (Read through a cast: the project's TypeScript library predates `cause`.)
  const c = e instanceof Error ? (e as Error & { cause?: unknown }).cause : undefined;
  const cause = c instanceof Error ? ` (${c.message})` : "";
  const msg = `${e instanceof Error ? e.message : String(e)}${cause}`;
  try {
    mkdirSync(OUT, { recursive: true });
    appendFileSync(LOG, `${formatCentral(Date.now())}  FAILED  |  ${msg}\r\n`, "utf8");
  } catch {
    // Nowhere left to record it; the exit code still reaches Task Scheduler.
  }
  console.error(`FAILED: ${msg}`);
  process.exitCode = 1;
});
