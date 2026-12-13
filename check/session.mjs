// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
/**
 * The two tests, for any website.
 *
 * **Watch it.** Use the site normally, with a made-up file, and look for that file in everything
 * the page sends. Also count the bytes that leave, which doesn't depend on being able to read them.
 *
 * **Cut the connection.** Open the page, cut the browser off from the internet, and only then give
 * it the file. If the result still comes out, no server did the work. Then connect again and keep
 * watching, in case the page held the file back to send later.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright";
import { makeFiles } from "./files.mjs";
import { needlesFor, newMarker, search } from "./markers.mjs";
import { logArguments, readLog } from "./network-log.mjs";
import { problemWith } from "./results.mjs";
import { sentBetween, startProxy } from "./proxy.mjs";

/**
 * Ordinary traffic after a file is added: opening a connection, asking for a script, an anonymous
 * count of visits. More than this can't be told apart from part of a file, so it isn't a pass.
 * Anything extra sent on coming back to the website counts towards the same limit.
 */
export const ORDINARY = 8000;

/** If a plain visit, with no file, already sends more than this, a file could hide in the next one. */
export const USUAL = 10_000;

/** How far the browser's log and the proxy's count may differ, in bytes. */
const AGREE = 2000;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A browser of its own for every test, so that its network log holds that test and nothing else.
 * Chromium only, because only Chromium keeps such a log.
 */
async function openBrowser(proxy, log, { headed, extraArguments }) {
  return chromium.launch({
    headless: !headed,
    // Local addresses normally skip the proxy. Here nothing may.
    proxy: { server: proxy.address, bypass: "<-loopback>" },
    args: [
      // These two kinds of traffic could otherwise go around it.
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--disable-quic",
      ...logArguments(log),
      ...extraArguments,
    ],
  });
}

/** What was sent, for the saved results: the words themselves if they are short and plain. */
function readable(body) {
  const text = body.toString("utf8");
  return body.length <= 4000 && !/[^\x20-\x7e\s]/.test(text) ? text : `${body.length} bytes`;
}

function withinAMinute(promise, message) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), 60_000);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Pages keep loading small things after they look ready. Wait for the traffic to stop. */
async function settle(proxy, { quiet = 2500, limit = 45_000 } = {}) {
  const end = Date.now() + limit;
  let last = JSON.stringify([...proxy.sent()]);
  let since = Date.now();
  while (Date.now() < end && Date.now() - since < quiet) {
    await pause(250);
    const now = JSON.stringify([...proxy.sent()]);
    if (now !== last) {
      last = now;
      since = Date.now();
    }
  }
}

/**
 * Run one test.
 *
 * `task.files` names the kinds of file to make. `task.run(page, kit)` uses the site and returns the
 * finished download, or leaves it to the person at the keyboard.
 *
 * `limit` ends a test that a website keeps open for ever. `afterwards` is how long to keep watching once the work is done, before leaving the page.
 */
export async function runTest({
  url,
  task,
  networkOff,
  afterwards = 10_000,
  headed = false,
  limit = 10 * 60_000,
  extraArguments = [],
}) {
  const markers = {
    nameMarker: newMarker("NQ"),
    textMarker: newMarker("TQ"),
    typedMarker: newMarker("PQ"),
  };
  const folder = await mkdtemp(join(tmpdir(), "no-upload-check-"));
  const log = join(folder, "network-log.json");
  const proxy = await startProxy();
  let browser;
  // Closing the browser makes whatever is being waited for give up, and the test ends unfinished.
  const alarm = setTimeout(() => void browser?.close().catch(() => {}), limit);
  try {
    browser = await openBrowser(proxy, log, { headed, extraArguments });
    const version = browser.version();
    const files = await makeFiles(task.files, markers, browser);
    const needles = needlesFor({ ...markers, files });
    const context = await browser.newContext({
      acceptDownloads: true,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const visit = async () => {
      await page.goto(url, { waitUntil: "load", timeout: 60_000 });
      await settle(proxy);
    };
    await visit();
    // A second visit, before any file, shows what coming back to this website normally takes.
    const first = proxy.sent();
    await visit();
    const before = proxy.sent();
    const started = Date.now();
    const refusedBefore = proxy.refused();

    if (networkOff) {
      proxy.cut();
      await context.setOffline(true);
    }

    let outcome;
    try {
      const download = await task.run(page, {
        files: files.map(({ name, mimeType, buffer }) => ({ name, mimeType, buffer })),
        typed: markers.typedMarker,
        networkOff: Boolean(networkOff),
      });
      outcome = { finished: true };
      if (download) {
        const path = join(folder, "result");
        await withinAMinute(download.saveAs(path), "the finished file never finished downloading");
        const result = await readFile(path);
        const name = download.suggestedFilename();
        const problem = problemWith(name, result, files);
        outcome = problem
          ? { finished: false, error: problem }
          : { finished: true, name: name.replaceAll(markers.nameMarker, ""), bytes: result.length };
      }
    } catch (error) {
      outcome = { finished: false, error: String(error.message ?? error).split("\n")[0] };
    }

    let attempts = 0;
    if (networkOff) {
      attempts = proxy.refused() - refusedBefore;
      proxy.restore();
      await context.setOffline(false);
    }
    await pause(afterwards);
    // A page can send something as you leave it, so leave it, and any window it opened.
    for (const opened of context.pages()) await opened.goto("about:blank").catch(() => {});
    await pause(1500);
    await settle(proxy, { quiet: 1500, limit: 15_000 });
    const left = proxy.sent();
    // Or keep something in the browser and send it the next time you come, so come back.
    if (!page.isClosed()) {
      await visit().catch(() => {});
      await pause(2000);
    }
    const end = proxy.sent();

    // Closing the browser finishes its log.
    await browser.close();
    const { requests, bytes: logged } = await readLog(log);
    const leaks = [];
    const unread = [];
    for (const { method, url: address, parts, complete = true } of requests) {
      const results = parts.map((part) => search(part, needles));
      const found = new Set(results.flatMap((result) => result.found));
      if (found.size) leaks.push({ method, url: address, found: [...found] });
      if (!complete || results.some((result) => !result.complete)) unread.push(address);
    }
    for (const address of proxy.asked()) {
      const { found } = search(Buffer.from(address), needles);
      if (found.length) leaks.push({ method: "website name", url: address, found });
    }

    const total = (from, to) => sentBetween(from, to).reduce((sum, { bytes }) => sum + bytes, 0);
    const bytesOut = sentBetween(before, left);
    return judge({
      networkOff: Boolean(networkOff),
      url,
      browser: `Chromium ${version}`,
      files: files.map(({ name, buffer }) => ({ name, bytes: buffer.length })),
      fileBytes: files.reduce((sum, file) => sum + file.buffer.length, 0),
      // The least room the files could take up, if they were compressed before being sent.
      packedBytes: files.reduce(
        (sum, file) => sum + Math.min(file.buffer.length, gzipSync(file.buffer).length),
        0,
      ),
      outcome,
      attempts,
      leaks,
      unread,
      // The browser's log and the proxy each count what was sent. They have to agree.
      logged,
      counted: total(new Map(), proxy.sent()) - proxy.names(),
      bytesOut,
      totalOut: total(before, left),
      usualVisit: total(first, before),
      nextVisit: total(left, end),
      requests: requests
        .filter(({ at, method }) => at >= started && method !== "CONNECT")
        .map(({ method, url: address, parts }) => ({
          method,
          url: address,
          ...(parts[1] ? { sent: readable(parts[1]) } : {}),
        })),
    });
  } finally {
    clearTimeout(alarm);
    await browser?.close().catch(() => {});
    await proxy.stop();
    await rm(folder, { recursive: true, force: true });
  }
}

/**
 * Turn what was seen into a verdict. The order matters: a leak is a leak even if the tool also
 * failed to finish, and a run that proves nothing is never called a pass.
 */
export function judge(result) {
  const reasons = [];
  let verdict = "pass";
  if (result.leaks.length) {
    verdict = "fail";
    for (const { url, found } of result.leaks) reasons.push(`Sent ${found.join(", ")} to ${url}`);
  }
  const unclear = (reason) => {
    if (verdict === "pass") verdict = "unclear";
    reasons.push(reason);
  };
  const extra = result.totalOut + Math.max(0, result.nextVisit - result.usualVisit);
  if (extra >= result.packedBytes / 2) {
    verdict = "fail";
    reasons.push(
      `${extra} bytes left the browser because the file was added, enough to hold half of it or more`,
    );
  } else if (extra > ORDINARY) {
    unclear(
      `${extra} bytes left the browser after the file was added. That is more than ordinary traffic, and this can't tell what it was`,
    );
  }
  if (result.usualVisit > USUAL) {
    unclear(
      `This website sends ${result.usualVisit} bytes on a plain visit, so this can't tell whether a file was hidden in the next one`,
    );
  }
  for (const address of new Set(result.unread))
    unclear(`Couldn't read what was sent to ${address}`);
  if (Math.abs(result.logged - result.counted) > AGREE) {
    unclear(
      `The browser's log has ${result.logged} bytes, but ${result.counted} were counted leaving`,
    );
  }
  if (verdict === "pass" && !result.outcome.finished) {
    verdict = "unfinished";
    reasons.push(`The tool didn't finish: ${result.outcome.error}`);
  }
  return { ...result, verdict, reasons };
}
