import { describe, expect, it } from "vitest";
import {
  dumpFrontmatterYaml,
  mergeFrontmatterYaml,
  parseFrontmatterYaml,
} from "./frontmatter-yaml.js";

describe("parseFrontmatterYaml", () => {
  it("keeps an unquoted date as the string it is in the file", () => {
    const data = parseFrontmatterYaml("created: 2026-09-03") as Record<string, unknown>;

    expect(data["created"]).toBe("2026-09-03");
    expect(data["created"]).not.toBeInstanceOf(Date);
  });

  it("keeps non-date scalars typed", () => {
    const data = parseFrontmatterYaml(
      "count: 42\nratio: 1.5\ndraft: true\nempty: null\nname: text",
    ) as Record<string, unknown>;

    expect(data).toEqual({
      count: 42,
      ratio: 1.5,
      draft: true,
      empty: null,
      name: "text",
    });
  });

  it("returns undefined for an empty block", () => {
    expect(parseFrontmatterYaml("")).toBeUndefined();
  });
});

describe("dumpFrontmatterYaml", () => {
  it("writes a date value back unquoted", () => {
    expect(dumpFrontmatterYaml({ created: "2026-09-03" })).toBe("created: 2026-09-03");
  });

  it("does not leave a trailing newline, so it can be assigned to a yaml node", () => {
    expect(dumpFrontmatterYaml({ title: "Page" })).toBe("title: Page");
  });
});

describe("mergeFrontmatterYaml", () => {
  it("adds new keys and leaves untouched keys unchanged", () => {
    const merged = mergeFrontmatterYaml(
      "title: Page\ncreated: 2026-09-03",
      { status: "published" },
    );

    expect(merged).toBe("title: Page\ncreated: 2026-09-03\nstatus: published");
  });

  it("overwrites an existing key with the patched value", () => {
    expect(mergeFrontmatterYaml("title: Old", { title: "New" })).toBe("title: New");
  });

  it("yields just the patch when there is no usable existing block", () => {
    expect(mergeFrontmatterYaml("", { created: "2026-09-03" })).toBe("created: 2026-09-03");
    expect(mergeFrontmatterYaml("just a string", { title: "Page" })).toBe("title: Page");
  });
});
