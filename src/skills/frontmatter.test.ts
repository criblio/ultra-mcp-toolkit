import { describe, expect, it } from "vitest";

import { FrontmatterError, parseFrontmatter } from "./frontmatter.js";

const fm = (yaml: string, body = "# Body\n") => `---\n${yaml}\n---\n${body}`;

describe("parseFrontmatter", () => {
  it("parses plain scalars and splits off the body", () => {
    const { data, body } = parseFrontmatter(fm("name: jira\ndescription: Query Jira tickets."));
    expect(data).toEqual({ name: "jira", description: "Query Jira tickets." });
    expect(body).toBe("# Body\n");
  });

  it("resolves core-schema types for plain scalars", () => {
    const { data } = parseFrontmatter(
      fm("a: true\nb: False\nc: null\nd: ~\ne: 42\nf: -1.5\ng: 2.1.0\nh: 1e3\ni: yes"),
    );
    expect(data).toEqual({ a: true, b: false, c: null, d: null, e: 42, f: -1.5, g: "2.1.0", h: 1000, i: "yes" });
  });

  it("strips inline comments from plain scalars only", () => {
    const { data } = parseFrontmatter(fm(`a: value # note\nb: "keep # this"\nc: x#y`));
    expect(data).toEqual({ a: "value", b: "keep # this", c: "x#y" });
  });

  it("handles quoted scalars and escapes", () => {
    const { data } = parseFrontmatter(fm(`a: "say \\"hi\\"\\n"\nb: 'it''s: fine'`));
    expect(data).toEqual({ a: 'say "hi"\n', b: "it's: fine" });
  });

  it("folds `>-` blocks the way YAML does", () => {
    const yaml = [
      "description: >-",
      "  Query Jira tickets, comments, sprints, boards, and JQL searches via the",
      "  bundled jira-cli shell binary.",
      "",
      "  Second paragraph.",
      "name: jira",
    ].join("\n");
    const { data } = parseFrontmatter(fm(yaml));
    expect(data.description).toBe(
      "Query Jira tickets, comments, sprints, boards, and JQL searches via the bundled jira-cli shell binary.\nSecond paragraph.",
    );
    expect(data.name).toBe("jira");
  });

  it("keeps more-indented lines literal inside folded blocks", () => {
    const { data } = parseFrontmatter(fm("d: >\n  a\n    code\n  b"));
    expect(data.d).toBe("a\n  code\nb\n");
  });

  it("applies chomping to literal blocks", () => {
    const yaml = (h: string) => `d: ${h}\n  line1\n  line2\n\n\nnext: 1`;
    expect(parseFrontmatter(fm(yaml("|"))).data.d).toBe("line1\nline2\n");
    expect(parseFrontmatter(fm(yaml("|-"))).data.d).toBe("line1\nline2");
    expect(parseFrontmatter(fm(yaml("|+"))).data.d).toBe("line1\nline2\n\n\n");
  });

  it("parses nested mappings and sequences", () => {
    const yaml = [
      "metadata:",
      "  version: 2.1.0",
      "  owner:",
      "    team: platform",
      "tags:",
      "  - jira",
      "  - 'jql'",
      "flow: [a, \"b, c\", 3]",
      "same-indent:",
      "- x",
    ].join("\n");
    expect(parseFrontmatter(fm(yaml)).data).toEqual({
      metadata: { version: "2.1.0", owner: { team: "platform" } },
      tags: ["jira", "jql"],
      flow: ["a", "b, c", 3],
      "same-indent": ["x"],
    });
  });

  it("treats a key with no value and no nested block as null", () => {
    expect(parseFrontmatter(fm("a:\nb: 1")).data).toEqual({ a: null, b: 1 });
  });

  it("accepts CRLF line endings and comment lines", () => {
    const { data } = parseFrontmatter("---\r\n# comment\r\nname: x\r\n---\r\nbody");
    expect(data).toEqual({ name: "x" });
  });

  it.each([
    ["missing opening fence", "name: x\n---\n"],
    ["missing closing fence", "---\nname: x\n"],
  ])("rejects %s", (_label, source) => {
    expect(() => parseFrontmatter(source)).toThrow(FrontmatterError);
  });

  it.each([
    ["flow mapping", "a: {b: 1}"],
    ["anchor", "a: &x 1"],
    ["alias", "a: *x"],
    ["unquoted colon-space", "description: Use when: always"],
    ["duplicate key", "a: 1\na: 2"],
    ["mapping inside a sequence", "a:\n  - b: 1"],
    ["stray indentation", "a: 1\n  b: 2"],
    ["tab indentation", "a:\n\tb: 1"],
    ["unterminated quote", `a: "open`],
    ["text after quoted value", `a: "x" y`],
  ])("rejects unsupported or invalid syntax: %s", (_label, yaml) => {
    expect(() => parseFrontmatter(fm(yaml))).toThrow(FrontmatterError);
  });

  it("reports the file line number", () => {
    try {
      parseFrontmatter(fm("name: x\nbad: {y}"));
      expect.unreachable();
    } catch (err) {
      expect((err as FrontmatterError).line).toBe(3);
    }
  });
});
