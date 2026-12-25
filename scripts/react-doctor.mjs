#!/usr/bin/env node
// Runs React Doctor and picks a batch of files worth fixing in one pull request.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { parseArgs } from "node:util";

const RUNS_DIR = join(process.cwd(), ".tmp", "react-doctor", "runs");

const USAGE = `Usage:
  bun run doctor -- next-batch [--min-issues 75] [--max-issues 120] [--max-files 4]
  bun run doctor -- check-batch --run <run-id>
  bun run doctor -- file <path>
  bun run doctor -- top [--limit 10]

Examples:
  bun run doctor -- next-batch --min-issues 75 --max-issues 120
  bun run doctor -- file packages/ui/src/components/chat/ChatInput.tsx
  bun run doctor -- check-batch --run 2026-05-14T12-31-44Z`;

// How much a fix is worth, by rule. A rule not listed here is worth 50.
const RULES_BY_PRIORITY = {
  100: ["effect-needs-cleanup"],
  95: ["no-mutable-in-deps"],
  90: ["click-events-have-key-events"],
  88: ["no-static-element-interactions"],
  86: ["no-direct-state-mutation"],
  85: ["no-secrets-in-client-code"],
  84: ["no-danger"],
  82: ["no-prevent-default"],
  80: ["async-await-in-loop", "server-sequential-independent-await"],
  78: ["async-parallel"],
  76: ["async-defer-await"],
  75: ["js-set-map-lookups"],
  74: ["js-index-maps"],
  72: ["js-cache-property-access"],
  70: ["advanced-event-handler-refs", "client-passive-event-listeners"],
  68: ["js-combine-iterations"],
  66: ["js-flatmap-filter", "js-batch-dom-css"],
  64: ["js-cache-storage", "js-hoist-intl", "js-hoist-regexp", "js-length-check-first", "js-min-max-loop"],
  62: ["js-tosorted-immutable", "no-fetch-in-effect", "rerender-state-only-in-handlers"],
  60: [
    "rerender-functional-setstate", "rerender-lazy-state-init", "rerender-memo-before-early-return",
    "rerender-memo-with-default-value",
  ],
  58: ["rendering-hydration-mismatch-time", "rendering-hydration-no-flicker", "rendering-usetransition-loading"],
  56: ["rendering-conditional-render", "rendering-svg-precision"],
  55: ["no-unknown-property"],
  54: ["no-autofocus"],
  52: ["no-array-index-as-key", "no-react19-deprecated-apis"],
  48: ["no-long-transition-duration", "no-tiny-text", "prefer-dynamic-import", "use-lazy-motion"],
  45: ["duplicates", "no-barrel-import"],
  44: ["no-derived-useState"],
  42: [
    "no-derived-state-effect", "no-effect-chain", "no-effect-event-handler", "no-mirror-prop-effect",
    "no-prop-callback-in-effect", "prefer-use-effect-event",
  ],
  40: ["no-cascading-set-state", "no-usememo-simple-expression"],
  35: ["design-no-redundant-size-axes", "design-no-redundant-padding-axes"],
  34: ["design-no-em-dash-in-jsx-text", "design-no-space-on-flex-children", "design-no-three-period-ellipsis"],
  32: ["no-inline-prop-on-memo-component"],
  30: ["no-many-boolean-props", "no-polymorphic-children"],
  28: ["no-render-in-render"],
  26: ["prefer-useReducer"],
  24: ["no-generic-handler-names"],
  15: ["no-giant-component"],
  10: ["exports", "types"],
  5: ["files"],
};
const PRIORITY_BY_RULE = new Map(
  Object.entries(RULES_BY_PRIORITY).flatMap(([priority, rules]) => rules.map((rule) => [rule, Number(priority)])),
);
const priorityOf = ({ rule }) => PRIORITY_BY_RULE.get(rule) ?? 50;

const sum = (numbers) => numbers.reduce((total, number) => total + number, 0);

const runReactDoctor = () => JSON.parse(execFileSync(
  "npx",
  ["react-doctor@latest", "--project", "pichamber-monorepo", "--json", "--offline", "--fail-on", "none"],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
));

const diagnosticsOf = (report) => (
  report.diagnostics ?? report.projects?.flatMap((project) => project.diagnostics ?? []) ?? []
);

const groupByFile = (diagnostics) => Map.groupBy(diagnostics, ({ filePath }) => filePath);

/** [label, count] pairs, most frequent first. */
const countBy = (diagnostics, label) => [...Map.groupBy(diagnostics, label)]
  .map(([key, matches]) => [key, matches.length])
  .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
const ruleLabel = ({ category, rule }) => `${category} / ${rule}`;
const countRules = (diagnostics) => countBy(diagnostics, ruleLabel);
const categoryLine = (diagnostics) => countBy(diagnostics, ({ category }) => category)
  .map(([category, count]) => `${category} ${count}`).join(", ");

/** What fixing a file is worth: high for valuable rules, low when style noise makes up most of it. */
const fileScore = (diagnostics) => {
  const priorities = diagnostics.map(priorityOf);
  const valuable = priorities.filter((priority) => priority >= 66).length;
  const noisy = priorities.filter((priority) => priority <= 35).length;
  const noisePenalty = noisy > priorities.length / 2 ? priorities.length * 35 : noisy * 8;
  return sum(priorities) + valuable * 25 - noisePenalty;
};

/** [path, diagnostics] pairs, the file most worth fixing first. */
const rankFiles = (diagnostics) => [...groupByFile(diagnostics)].sort((a, b) => (
  fileScore(b[1]) - fileScore(a[1]) || b[1].length - a[1].length || a[0].localeCompare(b[0])
));

const selectBatch = (files, { minIssues, maxIssues, maxFiles }) => {
  const batch = (selected, reason, flags = {}) => ({ selected, oversized: false, belowTarget: false, reason, ...flags });
  if (files.length === 0) return batch([], "No diagnostics found.");

  const fitting = files.find(([, diagnostics]) => diagnostics.length >= minIssues && diagnostics.length <= maxIssues);
  if (fitting) return batch([fitting], "A prioritized file already fits the target window.");
  const oversized = files.find(([, diagnostics]) => diagnostics.length > maxIssues);
  if (oversized) {
    return batch([oversized], "A prioritized file exceeds the target window and was selected as a single complete-file batch.", { oversized: true });
  }

  const selected = [];
  let total = 0;
  for (const file of files) {
    if (selected.length === maxFiles || total >= minIssues) break;
    if (total + file[1].length > maxIssues) continue;
    selected.push(file);
    total += file[1].length;
  }
  return total >= minIssues
    ? batch(selected, "Added complete files until the batch reached the target window.")
    : batch(selected, "No combination reached the minimum without exceeding the maximum; selected the best smaller complete-file batch.", { belowTarget: true });
};

/** Names for the batch's branch and pull request, from its files. */
const nameBatch = (runId, filePaths) => {
  const stems = filePaths.map((filePath) => basename(filePath, extname(filePath)));
  const timestamp = runId.replace(/[-Z]/g, "").replace("T", "-");
  const slug = stems.slice(0, 3).join("-")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  const batchName = `rd-${timestamp}-${slug || "batch"}`;
  const area = stems.slice(0, 2).join(" and ") + (stems.length > 2 ? ` plus ${stems.length - 2}` : "");
  const title = area.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()).trim();
  return {
    batchName,
    branchName: `react-doctor/${batchName}`,
    prTitle: `Reduce React Doctor diagnostics in ${title}`,
  };
};

const describe = (diagnostic) => (
  `line ${diagnostic.line ?? "?"}:${diagnostic.column ?? "?"}  ${diagnostic.severity}  ${ruleLabel(diagnostic)}`
);

const printReportSummary = (report) => {
  const summary = report.summary ?? {};
  console.log(`Repository score: ${summary.score ?? "unknown"} / 100 ${summary.scoreLabel ?? ""}`.trim());
  console.log(`Total diagnostics: ${summary.totalDiagnosticCount ?? diagnosticsOf(report).length} issues across ${summary.affectedFileCount ?? "unknown"} files`);
  console.log(`Severity: ${summary.errorCount ?? 0} errors, ${summary.warningCount ?? 0} warnings`);
};

const printBatchNames = ({ runId, batchName, branchName, prTitle }) => {
  console.log(`Run ID: ${runId}\nBatch name: ${batchName}\nBranch name: ${branchName}\nPR title: ${prTitle}`);
};

const nextBatch = ({ minIssues, maxIssues, maxFiles }) => {
  if (minIssues > maxIssues) throw new Error("--min-issues cannot be greater than --max-issues.");
  const report = runReactDoctor();
  const { selected, ...selection } = selectBatch(rankFiles(diagnosticsOf(report)), { minIssues, maxIssues, maxFiles });
  const runId = new Date().toISOString().replace(/:/g, "-").replace(/\.\d+Z$/, "Z");
  const selectedFiles = selected.map(([filePath, diagnostics]) => ({
    filePath, diagnosticCount: diagnostics.length, rules: countRules(diagnostics),
  }));
  const batch = {
    runId,
    ...nameBatch(runId, selectedFiles.map(({ filePath }) => filePath)),
    minIssues, maxIssues, maxFiles, selectedFiles, ...selection,
  };

  const runDir = join(RUNS_DIR, runId);
  const baselinePath = join(runDir, "baseline.json");
  const batchPath = join(runDir, "batch.json");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(batchPath, `${JSON.stringify(batch, null, 2)}\n`);

  console.log("React Doctor Next Batch\n");
  printBatchNames(batch);
  console.log(`Baseline: ${baselinePath}\nBatch metadata: ${batchPath}\n`);
  printReportSummary(report);
  console.log(`
Batch window: ${minIssues}-${maxIssues} diagnostics
Selection mode: complete files only
Batch total: ${sum(selectedFiles.map((file) => file.diagnosticCount))} diagnostics
Oversized: ${batch.oversized ? "yes" : "no"}
Below target: ${batch.belowTarget ? "yes" : "no"}
Selection reason: ${batch.reason}

Selected files:`);
  selected.forEach(([filePath, diagnostics], index) => {
    console.log(`${index + 1}. ${filePath}`);
    console.log(`   Diagnostics: ${diagnostics.length}`);
    console.log(`   Categories: ${categoryLine(diagnostics)}`);
    console.log("   Rules:");
    for (const [rule, count] of countRules(diagnostics).slice(0, 10)) console.log(`   ${String(count).padStart(3)}  ${rule}`);
    console.log("   Diagnostics:");
    for (const diagnostic of diagnostics) console.log(`   ${describe(diagnostic)}\n     ${diagnostic.message}`);
    console.log("");
  });
};

const checkBatch = (runId) => {
  if (!runId) throw new Error("Missing --run <run-id>.");
  const [baselinePath, batchPath] = ["baseline.json", "batch.json"].map((file) => join(RUNS_DIR, runId, file));
  if (!existsSync(baselinePath) || !existsSync(batchPath)) throw new Error(`Unknown run: ${runId}`);
  const batch = JSON.parse(readFileSync(batchPath, "utf8"));
  const baselineDiagnostics = diagnosticsOf(JSON.parse(readFileSync(baselinePath, "utf8")));
  const current = runReactDoctor();
  const currentDiagnostics = diagnosticsOf(current);
  const baselineByFile = groupByFile(baselineDiagnostics);
  const currentByFile = groupByFile(currentDiagnostics);
  const files = batch.selectedFiles.map(({ filePath }) => ({
    filePath,
    before: baselineByFile.get(filePath)?.length ?? 0,
    after: currentByFile.get(filePath)?.length ?? 0,
  }));

  console.log("React Doctor Batch Check\n");
  printBatchNames(batch);
  console.log("\nSelected files:");
  for (const { filePath, before, after } of files) {
    console.log(`${filePath}\n  Before: ${before}\n  After:  ${after}\n  Delta:  ${after - before}`);
  }

  const before = sum(files.map((file) => file.before));
  const after = sum(files.map((file) => file.after));
  const outsideDelta = (currentDiagnostics.length - after) - (baselineDiagnostics.length - before);
  console.log(`
Batch result:
Fixed diagnostics in selected files: ${Math.max(0, before - after)}
Remaining diagnostics in selected files: ${after}
Diagnostics outside selected files delta: ${outsideDelta}

Current repository summary:`);
  printReportSummary(current);
};

const showFile = (filePath) => {
  if (!filePath) throw new Error("Missing file path. Usage: bun run doctor -- file <path>");
  const diagnostics = groupByFile(diagnosticsOf(runReactDoctor())).get(filePath) ?? [];
  console.log(`${filePath}\n${diagnostics.length} issues\n`);
  if (diagnostics.length === 0) return;
  console.log("Rules:");
  for (const [rule, count] of countRules(diagnostics)) console.log(`${String(count).padStart(4)}  ${rule}`);
  console.log("\nIssues:");
  for (const diagnostic of diagnostics) {
    console.log(`${describe(diagnostic)}\n  ${diagnostic.message}`);
    if (diagnostic.help && diagnostic.help !== diagnostic.message) console.log(`  Help: ${diagnostic.help}`);
  }
};

const showTop = (limit) => {
  console.log(`Top ${limit} files by prioritized React Doctor diagnostics\n`);
  for (const [filePath, diagnostics] of rankFiles(diagnosticsOf(runReactDoctor())).slice(0, limit)) {
    console.log(`${String(diagnostics.length).padStart(4)}  ${filePath}\n      ${categoryLine(diagnostics)}`);
  }
};

try {
  const { positionals: [command, filePath], values } = parseArgs({
    allowPositionals: true,
    options: {
      "min-issues": { type: "string", default: "75" },
      "max-issues": { type: "string", default: "120" },
      "max-files": { type: "string", default: "4" },
      limit: { type: "string", default: "10" },
      run: { type: "string" },
      help: { type: "boolean" },
    },
  });
  const positiveInt = (name) => {
    const value = Number(values[name]);
    if (!Number.isInteger(value) || value <= 0) throw new Error(`Invalid --${name}: expected a positive integer.`);
    return value;
  };

  if (!command || command === "help" || values.help) {
    console.log(USAGE);
  } else if (command === "next-batch") {
    nextBatch({ minIssues: positiveInt("min-issues"), maxIssues: positiveInt("max-issues"), maxFiles: positiveInt("max-files") });
  } else if (command === "check-batch") {
    checkBatch(values.run);
  } else if (command === "file") {
    showFile(filePath);
  } else if (command === "top") {
    showTop(positiveInt("limit"));
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
