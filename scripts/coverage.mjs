// Repo-wide line coverage: one command, one number.
//
//   pnpm coverage                          # run every pass, merge, print the table (HTML in coverage/index.html)
//   pnpm coverage --min 80                 # exit non-zero when repo-wide line coverage is below 80%
//   pnpm coverage --only web --shard 1/3   # run one slice only (CI): its raw data lands in coverage/runs/web-1of3/
//   pnpm coverage --merge-only --min 80    # only merge the slices under coverage/runs/ (CI's last coverage job)
//
// Two passes then a merge, since apps/web has its own config (`@/` alias, per-extension environments) that the root projects can't absorb:
//   1) packages (root `test.projects`)
//   2) apps/web (logic, server and dom projects)
// Each pass (or each shard of one, via Vitest's own `--shard`) emits raw istanbul data merged per file; hits for a file covered by two slices add up.
//
// istanbul, not v8: istanbul counts never-loaded files in the denominator (v8 drops them and inflates the number).
// Every slice reports every included file, loaded or not, so the merged denominator doesn't depend on how the files were sharded.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import libCoverage from "istanbul-lib-coverage";
import libReport from "istanbul-lib-report";
import reports from "istanbul-reports";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, "coverage");
const RUNS_DIR = join(OUT, "runs");
const WEB = join(ROOT, "apps/web");

// Excluded: code that isn't ours or isn't executable logic. Think before adding one; don't use this to pad the number.
const EXCLUDE = [
  "**/node_modules/**",
  "**/tests/**",
  "**/*.test.{ts,tsx}",
  "**/*.d.ts",
  "**/*.md", // docs kept next to the source they explain; the instrumenter would try to parse them
  // Vendored beUI / shadcn components, not our code.
  "packages/ui/src/components/**",
  "**/routeTree.gen.ts", // TanStack Router generated
  "**/drizzle/**", // migration SQL and drizzle-kit output
];

const RUNS = [
  { name: "packages", cwd: ROOT, include: "packages/**/src/**" },
  { name: "web", cwd: WEB, include: "src/**" },
];

const argOf = (flag) => {
  const at = process.argv.indexOf(flag);
  return at === -1 ? undefined : process.argv[at + 1];
};
const fail = (message) => {
  console.error(`[coverage] ${message}`);
  process.exit(1);
};

const only = argOf("--only");
const shard = argOf("--shard");
const mergeOnly = process.argv.includes("--merge-only");
const minArg = argOf("--min");

if (only !== undefined && !RUNS.some((run) => run.name === only)) {
  fail(`--only takes one of: ${RUNS.map((run) => run.name).join(", ")}`);
}
if (shard !== undefined && (only === undefined || !/^[1-9]\d*\/[1-9]\d*$/.test(shard))) {
  fail("--shard needs --only and an index/count, e.g. --only web --shard 1/3");
}
const [shardIndex, shardCount] = shard ? shard.split("/").map(Number) : [1, 1];
if (shardIndex > shardCount) fail(`--shard ${shard}: index above count`);

// A slice is named after its pass and shard (`web-2of3`), so the merge can tell whether any is missing.
const sliceName = (run, index, count) => (count === 1 ? run : `${run}-${index}of${count}`);

const flags = (run, slice) => [
  "--coverage.enabled",
  "--coverage.provider=istanbul",
  "--coverage.reporter=json",
  `--coverage.reportsDirectory=${join(RUNS_DIR, slice)}`,
  `--coverage.include=${run.include}`,
  // apps/web paths resolve against its own root; root-style exclusions are harmless there and the wildcard ones hold for both.
  ...EXCLUDE.map((p) => `--coverage.exclude=${p}`),
];

const runSlice = (run, index, count) => {
  const slice = sliceName(run.name, index, count);
  rmSync(join(RUNS_DIR, slice), { recursive: true, force: true });
  console.log(`\n[coverage] ${slice}`);
  const shardArgs = count === 1 ? [] : [`--shard=${index}/${count}`];
  const r = spawnSync("pnpm", ["exec", "vitest", "run", ...shardArgs, ...flags(run, slice)], {
    cwd: run.cwd,
    stdio: "inherit",
  });
  // Stop on red tests: coverage measured from failing tests is meaningless.
  if (r.status !== 0) process.exit(r.status ?? 1);
};

if (only !== undefined) {
  runSlice(
    RUNS.find((run) => run.name === only),
    shardIndex,
    shardCount,
  );
  // A slice's data is partial; the number comes from the merge.
  process.exit(0);
}

if (!mergeOnly) {
  rmSync(OUT, { recursive: true, force: true });
  for (const run of RUNS) runSlice(run, 1, 1);
}

// Every pass must be present, each either whole or as a complete set of shards of one count.
const found = existsSync(RUNS_DIR) ? readdirSync(RUNS_DIR) : [];
const slices = [];
for (const run of RUNS) {
  const mine = found.filter((s) => s === run.name || s.startsWith(`${run.name}-`));
  const counts = new Set(mine.map((s) => Number(s.match(/of(\d+)$/)?.[1] ?? 1)));
  if (counts.size !== 1)
    fail(
      `${run.name}: expected one whole run or one set of shards, found ${mine.join(", ") || "none"}`,
    );
  const [count] = counts;
  for (let index = 1; index <= count; index++) {
    const file = join(RUNS_DIR, sliceName(run.name, index, count), "coverage-final.json");
    if (!existsSync(file)) fail(`missing ${relative(ROOT, file)}`);
    slices.push(file);
  }
}

const map = libCoverage.createCoverageMap({});
for (const file of slices) {
  map.merge(JSON.parse(readFileSync(file, "utf8")));
}

const context = libReport.createContext({ dir: OUT, coverageMap: map });
reports.create("html").execute(context);
reports.create("json-summary").execute(context);

// Summarised by area: packages by the segment before `packages/<...>/src`, apps/web by two levels under src.
const areaOf = (file) => {
  const rel = relative(ROOT, file);
  const pkg = rel.match(/^packages\/(.+?)\/src\//);
  if (pkg) return `packages/${pkg[1]}`;
  const web = rel.match(/^apps\/web\/src\/([^/]+(?:\/[^/]+)?)\//);
  return web ? `web/${web[1]}` : rel;
};
const areas = new Map();
for (const file of map.files()) {
  const lines = map.fileCoverageFor(file).toSummary().lines;
  const a = areas.get(areaOf(file)) ?? { total: 0, covered: 0 };
  a.total += lines.total;
  a.covered += lines.covered;
  areas.set(areaOf(file), a);
}

const pct = (c, t) => (t === 0 ? 100 : (100 * c) / t);
console.log("\nArea (by uncovered lines)                  Lines  Cover  Uncovered");
for (const [area, a] of [...areas].sort(
  (x, y) => y[1].total - y[1].covered - (x[1].total - x[1].covered),
)) {
  if (a.total === 0) continue;
  console.log(
    `${area.padEnd(40)} ${String(a.total).padStart(6)} ${pct(a.covered, a.total).toFixed(1).padStart(6)}% ${String(a.total - a.covered).padStart(7)}`,
  );
}
const total = map.getCoverageSummary().lines;
console.log(`\nRepo-wide line coverage: ${total.pct}% (${total.covered} / ${total.total})`);
console.log(`HTML report: ${relative(ROOT, join(OUT, "index.html"))}`);

// The gate looks only at the repo-wide total, not per package: a thin small package shouldn't hold back the whole.
if (minArg !== undefined) {
  const min = Number(minArg);
  if (!Number.isFinite(min)) fail("--min needs a percentage, e.g. --min 80");
  if (total.pct < min) fail(`repo-wide line coverage ${total.pct}% is below the threshold ${min}%`);
}
