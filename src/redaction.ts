/** Defence in depth for diagnostic metadata. Never rely on pattern matching to store raw prompts or streams. */
export function maskCredentials(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/gi, "[redacted]")
    .replace(/\b[\w-]{0,80}(?:password|passwd|secret|token|api[_-]?key|authorization)\b["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "[redacted]")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{10,}/g, "[redacted]");
}

/** JSON data can include dynamic keys (e.g. agent names). Mask both sides before encoding. */
export function diagnosticData(value: unknown): unknown {
  if (typeof value === "string") return maskCredentials(value);
  if (Array.isArray(value)) return value.map(diagnosticData);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const sensitive = /(?:password|passwd|secret|token|api[_-]?key|authorization)$/i.test(key);
    return [maskCredentials(key), sensitive && typeof item === "string" ? "[redacted]" : diagnosticData(item)];
  }));
}

export function diagnosticJson(value: unknown, space?: number): string {
  return JSON.stringify(diagnosticData(value), null, space);
}
