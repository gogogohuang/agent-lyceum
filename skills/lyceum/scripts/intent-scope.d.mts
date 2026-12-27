type Rule = { kind: "literal" | "directory" | "glob"; value: string };
export function canonical(value: unknown): string | null;
export function scopeMatcher(paths: readonly Rule[], excludes: readonly Rule[]): ((value: string) => boolean) | null;
export function safePath(root: string, value: string, kind?: Rule["kind"]): boolean;
export function committedChanges(cwd: string, base: string, head: string): { paths: string[]; unsafe: Set<string> };
