// Only fixed labels cross the CLI boundary. Never retain provider output, paths or error messages.
export class SemanticFailure extends Error {
  constructor(readonly reason: string, message = "Semantic: " + reason) {
    super(message);
  }
}

export function receiptFailure(stderr: string) {
  if (/sandbox-exec|sandbox_apply|bwrap:|operation not permitted/i.test(stderr)) return "sandbox refused";
  if (/workspace routing discovery failed/i.test(stderr)) return "workspace routing discovery failed";
  if (/models refresh.*(?:failed|error)|failed to refresh available models/i.test(stderr)) return "models refresh failed";
  if (/connection failed|dns error|failed to lookup|error sending request/i.test(stderr)) return "connection failed";
  if (/unauthorized|not logged in|authentication failed/i.test(stderr)) return "login rejected";
  return "missing receipt";
}
