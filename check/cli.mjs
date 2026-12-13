#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { byHand } from "./by-hand.mjs";
import { FILE_KINDS } from "./files.mjs";
import { SITE, TASKS } from "./pdfcheetah.mjs";
import { describe, says } from "./report.mjs";
import { runTest } from "./session.mjs";

const HELP = `Does a website send your file anywhere? Use it with a made-up file and see.

  npm run check -- merge-pdf             check one PDFCheetah tool
  npm run check -- --all                 check every PDFCheetah tool
  npm run check -- https://example.com   check any website, with you at the controls

Options
  --file <kind>       the made-up file to use on another website (default: pdf)
                      ${FILE_KINDS.join(", ")}
  --headed            show the browser
  --wait <seconds>    how long to keep watching after the work is done (default: 10)
  --retry             try once more if a tool doesn't finish
  --at-once <n>       how many tools to check at the same time with --all (default: 1)
  --json <path>       save everything that was seen
  --no-statistics     ask PDFCheetah not to count the visit in its anonymous usage statistics.
                      Leave this out to test exactly what a visitor gets.

Ends with 0 if every check passed, 1 if any failed, 2 if any could not give an answer.`;

// Anything that goes wrong in this program itself is "no answer", never a failed check.
process.on("uncaughtException", (error) => stop(String(error.message ?? error)));
process.on("unhandledRejection", (error) => stop(String(error?.message ?? error)));

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    all: { type: "boolean", default: false },
    file: { type: "string", default: "pdf" },
    headed: { type: "boolean", default: false },
    wait: { type: "string", default: "10" },
    retry: { type: "boolean", default: false },
    "at-once": { type: "string", default: "1" },
    json: { type: "string" },
    "no-statistics": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});

function stop(message) {
  console.error(message);
  process.exit(2);
}

if (values.help || (!values.all && positionals.length === 0)) {
  console.log(HELP);
  process.exit(values.help ? 0 : 2);
}
if (!FILE_KINDS.includes(values.file)) stop(`No made-up file called ${values.file}`);
const atOnce = Number(values["at-once"]);
if (!Number.isInteger(atOnce) || atOnce < 1) stop("--at-once needs a whole number, 1 or more");

const wait = Number(values.wait);
if (!(wait >= 0)) stop("--wait needs a number of seconds");

const other = positionals.find((item) => /^https?:\/\//.test(item));
const jobs = [];
if (other) {
  if (positionals.length > 1 || values.all) stop("Check one website at a time.");
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  process.on("exit", () => ask.close());
  jobs.push({
    name: other,
    url: other,
    limit: 60 * 60_000,
    task: byHand(values.file, (question) => ask.question(question)),
  });
} else {
  const names = values.all ? Object.keys(TASKS) : positionals;
  for (const name of names) {
    if (!Object.hasOwn(TASKS, name))
      stop(`No PDFCheetah tool called ${name}. The names are:\n${Object.keys(TASKS).join("\n")}`);
    jobs.push({
      name,
      url: `${SITE}/${name}${values["no-statistics"] ? "?analytics=off" : ""}`,
      task: TASKS[name],
    });
  }
}

const noAnswer = (url, networkOff, error) => ({
  networkOff,
  url,
  verdict: "unfinished",
  reasons: [String(error.message ?? error).split("\n")[0]],
  outcome: { finished: false },
  fileBytes: 0,
  totalOut: 0,
  bytesOut: [],
  leaks: [],
});

const results = [];
const queue = [...jobs];
async function worker() {
  for (let job = queue.shift(); job; job = queue.shift()) {
    const tests = [];
    for (const networkOff of [false, true]) {
      const once = async () => {
        const started = new Date().toISOString();
        try {
          return {
            started,
            ...(await runTest({
              ...job,
              networkOff,
              afterwards: wait * 1000,
              headed: values.headed || Boolean(other),
            })),
          };
        } catch (error) {
          return { started, ...noAnswer(job.url, networkOff, error) };
        }
      };
      let result = await once();
      if (values.retry && result.verdict === "unfinished") {
        // Why the first try ended is kept, so that a second one is never hidden.
        result = { ...(await once()), tries: 2, firstTry: result.reasons };
      }
      tests.push(result);
    }
    results.push({ name: job.name, tests });
    console.log(`\n${job.name}\n${tests.map(describe).join("\n")}`);
  }
}
await Promise.all(Array.from({ length: Math.min(atOnce, jobs.length) }, worker));

const count = (verdict) =>
  results.filter(({ tests }) => tests.some((test) => test.verdict === verdict)).length;
const passed = results.filter(({ tests }) => tests.every((test) => test.verdict === "pass")).length;
console.log(`\n${passed} of ${results.length} passed both tests.`);
for (const verdict of ["fail", "unclear", "unfinished"]) {
  if (count(verdict)) console.log(`${says(verdict)}: ${count(verdict)}`);
}
if (values.json) {
  const path = resolve(values.json);
  await mkdir(dirname(path), { recursive: true });
  results.sort((a, b) => a.name.localeCompare(b.name));
  await writeFile(path, `${JSON.stringify({ results }, null, 2)}\n`);
}
process.exit(count("fail") ? 1 : passed === results.length ? 0 : 2);
