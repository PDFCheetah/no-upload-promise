// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
const SAYS = {
  pass: "PASS",
  fail: "FAIL",
  unfinished: "DID NOT FINISH",
  unclear: "NOT CLEAR",
};

export const size = (bytes) =>
  bytes < 1000
    ? `${bytes} B`
    : bytes < 1e6
      ? `${(bytes / 1000).toFixed(1)} KB`
      : `${(bytes / 1e6).toFixed(2)} MB`;

export const says = (verdict) => SAYS[verdict];

/** One test, in plain words. */
export function describe(result) {
  const title = `${says(result.verdict)}  ${result.networkOff ? "Cut the connection" : "Watch it"}${
    result.tries ? " (second try)" : ""
  }`;
  // The test never got as far as giving the website a file.
  if (!result.fileBytes)
    return [title, ...result.reasons.map((reason) => `  ${reason}`)].join("\n");
  const lines = [
    title,
    `  Your made-up file: ${size(result.fileBytes)}. Left the browser after you added it: ${size(result.totalOut)}.`,
  ];
  for (const { host, bytes } of result.bytesOut) lines.push(`    ${size(bytes)} to ${host}`);
  if (result.nextVisit !== undefined) {
    lines.push(
      `  Coming back afterwards: ${size(result.nextVisit)}. A visit normally takes ${size(result.usualVisit)}.`,
    );
  }
  if (result.networkOff) {
    lines.push(
      result.outcome.finished
        ? "  The tool finished its work with no connection."
        : "  The tool did not finish its work with no connection, so a server may be doing some of it.",
    );
    if (result.attempts)
      lines.push(`  Connections it tried to make while cut off: ${result.attempts}.`);
  }
  for (const reason of new Set(result.reasons)) lines.push(`  ${reason}`);
  return lines.join("\n");
}
