// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Standard League Ltd
/**
 * Any other website: you use it, and the file is added for you. `ask` puts a question to the person
 * at the keyboard and waits for the answer.
 */
export function byHand(kind, ask) {
  return {
    files: [kind],
    async run(page, { files, typed, networkOff }) {
      let given = false;
      let problem;
      const give = (chooser) => {
        chooser.setFiles(files).then(
          () => (given = true),
          () => (problem = "the website wouldn't take the file that way"),
        );
      };
      page.context().on("page", (opened) => opened.on("filechooser", give));
      page.on("filechooser", give);
      await ask(
        [
          "",
          networkOff
            ? "Second test. This window is cut off from the internet, on purpose."
            : "First test. Use the website in the window that opened.",
          "Press its button to choose a file, and the made-up file is added for you. Dragging a file in",
          `won't work here. If it asks you to type something, type ${typed}`,
          "When you have the finished file, or it won't go any further, press Enter here. ",
        ].join("\n"),
        page,
      );
      if (!given) throw new Error(problem ?? "the website was never given the file");
      const finished = await ask("Did you get the finished file? (y/n) ", page);
      if (!/^y/i.test(finished.trim())) throw new Error("you said there was no finished file");
    },
  };
}
