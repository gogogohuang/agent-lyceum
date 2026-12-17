import { describe, expect, it } from "vitest";
import { taskMessageBody, type PreparedTask } from "../src/task.js";

const task = (content: string) => ({ content, inline: true, bytes: content.length, copyPath: "/x/task.md" }) as unknown as PreparedTask;

describe("taskMessageBody subject", () => {
  it("uses the first heading or line, as before", () => {
    expect(taskMessageBody(task("# Fix the table\n\nbody")).subject).toBe("Fix the table");
    expect(taskMessageBody(task("\n\nfirst line\nsecond")).subject).toBe("first line");
  });
  it("skips a leading front-matter block (persona:/skills:), so the subject is not `---`", () => {
    expect(taskMessageBody(task("---\nskills: [a]\npersona: none\n---\n## Goal\n\nadd tests")).subject).toBe("Goal");
    expect(taskMessageBody(task("---\r\nskills: [a]\r\n---\r\n# Add tests\r\n")).subject).toBe("Add tests");
  });
  it("a `---` that is not a closed leading block is left alone", () => {
    expect(taskMessageBody(task("---\nno closing delimiter")).subject).toBe("---");
    expect(taskMessageBody(task("text\n---\nskills: [a]\n---\n")).subject).toBe("text");
  });
  it("the body still carries the whole task, front matter included", () => {
    expect(taskMessageBody(task("---\nskills: [a]\n---\nbody")).body).toContain("skills: [a]");
  });
});
