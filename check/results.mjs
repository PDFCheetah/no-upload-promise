// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
/** Whether a finished file is really a finished file: the kind it says it is, and not just the one you gave. */
const STARTS = {
  pdf: ["25504446"],
  zip: ["504b0304"],
  epub: ["504b0304"],
  png: ["89504e47"],
  jpg: ["ffd8ff"],
  jpeg: ["ffd8ff"],
  tiff: ["49492a00", "4d4d002a"],
  tif: ["49492a00", "4d4d002a"],
  webp: ["52494646"],
};
const TEXT = new Set(["txt", "md", "csv", "html", "json"]);

/** A plain description of what is wrong, or `null`. */
export function problemWith(name, bytes, inputs) {
  if (bytes.length === 0) return "the finished file was empty";
  const extension = name.split(".").pop().toLowerCase();
  if (STARTS[extension]) {
    const start = bytes.subarray(0, 4).toString("hex");
    if (bytes.length < 60 || !STARTS[extension].some((known) => start.startsWith(known))) {
      return `the finished file isn't a real ${extension} file`;
    }
  } else if (TEXT.has(extension)) {
    if (bytes.includes(0)) return `the finished file isn't a real ${extension} file`;
    if (extension === "json") {
      try {
        JSON.parse(bytes.toString("utf8"));
      } catch {
        return "the finished file isn't real JSON";
      }
    }
  } else {
    return `the finished file is of a kind this doesn't know: ${extension}`;
  }
  if (inputs.some(({ buffer }) => buffer.equals(bytes)))
    return "the finished file is the one it was given";
  return null;
}
