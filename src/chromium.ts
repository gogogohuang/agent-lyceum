import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { runChromium } from "./chromium-pipe.js";
import type { ResolvedProject } from "./config.js";
import { canonicalPath, isInside } from "./paths.js";
import { writePolicy } from "./policy.js";


const dimension = z.number().int().min(100).max(4096);
export const pageSchema = z.object({
  html: z.string().min(1).refine(s => Buffer.byteLength(s) <= 96 * 1024),
  width: dimension,
  height: dimension,
}).strict();
type Page = z.infer<typeof pageSchema>;

// Use the account's installation, never PATH, HOME, a package in the checkout
// or PLAYWRIGHT_BROWSERS_PATH. Protect the entire bundle (including dylibs).
function browser(project?: ResolvedProject) {
  if (process.platform !== "darwin") throw new Error("Chromium screenshots require macOS");
  const home = os.userInfo().homedir;
  const cache = path.join(home, "Library/Caches/ms-playwright");
  if (project) {
    const roots = [project.dir, ...Object.values(project.workspaces ?? {}).map(ws => ws.root)];
    for (const agent of Object.values(project.agents)) {
      const policy = writePolicy(project, agent);
      roots.push(...policy.allowDirs, ...policy.allowFiles, ...policy.readDirs);
    }
    for (const root of roots) {
      const target = canonicalPath(root).toLowerCase();
      if (isInside(target, cache.toLowerCase()) || isInside(cache.toLowerCase(), target)) {
        throw new Error("Chromium installation overlaps worker access");
      }
    }
  }
  const arch = process.arch === "x64" ? "x64" : "arm64";
  if (fs.existsSync(cache) && fs.realpathSync(cache) === cache) {
    const builds = fs.readdirSync(cache).filter(name => /^chromium_headless_shell-\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
    for (const build of builds) {
      const root = path.join(cache, build);
      const bin = path.join(root, "chrome-headless-shell-mac-" + arch, "chrome-headless-shell");
      if (!fs.existsSync(path.join(root, "INSTALLATION_COMPLETE")) || !fs.existsSync(bin)) continue;
      if (fs.realpathSync(bin) !== bin || !fs.statSync(bin).isFile()) throw new Error("Unsafe Chromium installation");
      fs.accessSync(bin, fs.constants.X_OK);
      return { bin, home };
    }
  }
  throw new Error("Playwright Chromium Headless Shell not found in ~/Library/Caches/ms-playwright");
}

// The worker acquires resources under its existing network policy. A data
// document has an opaque origin. Block even redirects, DNS and background
// requests at the OS boundary, independently of the document and Chrome flags.
export async function capturePage(page: Page, signal?: AbortSignal, project?: ResolvedProject): Promise<Buffer> {
  const { bin, home } = browser(project);
  // During a wake, keep the profile outside both the worker's writable
  // temporary directories and the browser installation.
  const scratch = project?.run?.dir ?? os.tmpdir();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(scratch, "lyceum-chrome-")));
  try {
    const profile = [
      "(version 1)(allow default)",
      "(deny network*)(deny file-write*)",
      '(allow file-write* (literal "/dev/null") (subpath ' + JSON.stringify(dir) + "))",
      '(deny file-read* (subpath ' + JSON.stringify(path.join(home, "Library/Application Support/Google")) + "))",
      '(deny file-read* (subpath ' + JSON.stringify(path.join(home, "Library/Application Support/Chromium")) + "))",
    ].join("\n");
    const png = await runChromium([
      "-p", profile, bin, "--headless", "--remote-debugging-pipe",
      "--single-process", "--no-zygote", "--in-process-gpu", "--disable-gpu",
      "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
      "--disable-extensions", "--disable-sync", "--disable-breakpad",
      "--force-device-scale-factor=1", "--user-data-dir=" + path.join(dir, "profile"),
      "about:blank",
    ], dir, page, signal);
    if (png.length > 24 * 1024 * 1024 || png.length < 45 ||
        png.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452" ||
        png.readUInt32BE(16) !== page.width || png.readUInt32BE(20) !== page.height ||
        png.subarray(-12).toString("hex") !== "0000000049454e44ae426082") {
      throw new Error("Chromium produced no valid PNG at the requested size");
    }
    return png;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
