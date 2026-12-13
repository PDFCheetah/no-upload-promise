#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
/**
 * Reads the rules PDFCheetah's live website serves its workers with, and compares them with
 * `worker-headers.json`.
 *
 * A worker is a program a page runs in the background. PDFCheetah's workers do most of the work on
 * your PDF. Each one arrives with a `Content-Security-Policy` header, and `connect-src` in it is the
 * list of places the browser will let that worker fetch from, upload to or open a socket to.
 * `'none'` means nowhere. This is about connections only. The check looks at everything that is sent.
 */
import { readFile } from "node:fs/promises";

const SITE = "https://www.pdfcheetah.com";
const expected = JSON.parse(
  await readFile(new URL("./worker-headers.json", import.meta.url), "utf8"),
);

async function get(path, method = "GET") {
  const response = await fetch(`${SITE}${path}`, { method, redirect: "error" });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return response;
}

/** PDFCheetah's own test addresses, which the live rules also list, for the same folder only. */
function isTestAddress(source, allowed) {
  let folder;
  try {
    folder = new URL(source.replace(":*", "")).pathname;
  } catch {
    return false;
  }
  const sameFolder = allowed.some(
    (entry) => entry !== "'none'" && new URL(entry).pathname === folder,
  );
  return (
    sameFolder &&
    (/^http:\/\/(?:localhost|127\.0\.0\.1):\*\//.test(source) ||
      /^https:\/\/[a-z]+\.pdfcheetah\.com\//.test(source))
  );
}

// The site's offline helper lists every script it keeps, so it names the workers now in use.
const list = await (await get("/sw.js")).text();
const addresses = [...new Set(list.match(/\/assets\/[A-Za-z0-9._-]+\.m?js/g) ?? [])];
addresses.push("/ocr/worker.min.js");

let problems = 0;
for (const { path, connectSrc } of expected.workers) {
  const start = path.slice(0, -1);
  const found = addresses.filter((address) => address.startsWith(start));
  if (!found.length) {
    problems += 1;
    console.log(`NOT FOUND  ${path}`);
  }
  for (const address of found) {
    const policy = (await get(address, "HEAD")).headers.get("content-security-policy") ?? "";
    const rule = policy
      .split(";")
      .map((part) => part.trim().split(/\s+/))
      .find(([name]) => name === "connect-src");
    const live = rule?.slice(1) ?? [];
    const missing = connectSrc.filter((source) => !live.includes(source));
    const extra = live.filter((source) => !connectSrc.includes(source));
    const unexpected = extra.filter((source) => !isTestAddress(source, connectSrc));
    const matches = rule && !missing.length && !unexpected.length;
    if (!matches) problems += 1;
    console.log(
      `${matches ? "MATCHES  " : "DIFFERENT"}  ${address}\n           may connect to: ${live.join(" ") || "(no rule)"}`,
    );
  }
}

// A worker with no rule written down here would otherwise go unseen.
const known = [...expected.workers.map(({ path }) => path), ...expected.sharedLibraries].map(
  (path) => path.slice(0, -1),
);
for (const address of addresses) {
  if (/\.worker[.-]/.test(address) && !known.some((start) => address.startsWith(start))) {
    problems += 1;
    console.log(`NOT LISTED  ${address}`);
  }
}

console.log(problems ? `\n${problems} didn't match.` : "\nEvery worker's live rule matches.");
process.exitCode = problems ? 1 : 0;
