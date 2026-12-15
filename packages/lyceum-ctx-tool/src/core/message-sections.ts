/** Required `##` sections per message type. `done` and `failure` are exempt. */
export const REQUIRED_SECTIONS: Record<"task" | "reply", string[]> = {
  task: ["Goal", "Acceptance criteria", "Scope", "Upstream"],
  reply: ["Changes", "Verification", "Open items", "Risks"],
};
