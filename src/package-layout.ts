import { fileURLToPath } from "node:url";

/** Runtime modules live under src/ during development and dist/src/ in the tarball. */
export function packageRootFrom(moduleUrl: string): string {
  return fileURLToPath(new URL(moduleUrl.endsWith(".ts") ? "../" : "../../", moduleUrl));
}
