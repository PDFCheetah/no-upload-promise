// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Standard League Ltd

/**
 * Which product this bundle was built for: the website, the desktop app or the browser extension.
 *
 * **A build-time constant.** Each is a different build of the same source, so which one a bundle is
 * is known when it is built, and the build defines it as a bare literal.
 *
 * What the desktop app turns off or replaces, and why the website's way is wrong inside an installed
 * app:
 *
 *  - **The service worker and its update prompt.** The app's files are on disk already, and it is
 *    updated as an app.
 *  - **The analytics beacon.** It posts to the site's own origin, which the app is not, and the
 *    page has no network. So the app's events go to its host process instead, which posts them to the
 *    website, with a switch in Settings to turn them off.
 */
export type BuildTarget = "web" | "desktop" | "extension";

/** The build defines it as a bare `true` or `false`. */
declare const __PDFCHEETAH_DESKTOP__: boolean;

/** The extension's build defines it as `true`, every other build as `false`. */
declare const __PDFCHEETAH_EXTENSION__: boolean;

/**
 * True in the desktop app's bundle, false on the website. **Exported as the defined literal itself**,
 * not computed from another constant: the bundler inlines a literal at every import, so a branch on
 * it folds and the app's modules leave the website's bundle.
 */
export const IS_DESKTOP_APP: boolean = __PDFCHEETAH_DESKTOP__;

/**
 * True in the browser extension's bundle, false on the website and in the desktop app. The extension
 * is the tools alone, packaged: it leaves out the website's prose, the offline card and the
 * analytics, and it keeps the privacy card, its one way to delete the local working files. A literal
 * for the same reason as the one above.
 */
export const IS_BROWSER_EXTENSION: boolean = __PDFCHEETAH_EXTENSION__;

/** Anything but the app or the extension is the website, so a build that forgets a flag is the site. */
export const BUILD_TARGET: BuildTarget = IS_DESKTOP_APP
  ? "desktop"
  : IS_BROWSER_EXTENSION
    ? "extension"
    : "web";
