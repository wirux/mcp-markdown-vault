import yaml from "js-yaml";

/**
 * YAML 1.2 core schema for frontmatter.
 *
 * js-yaml's default schema includes the timestamp type, so an unquoted
 * `created: 2026-09-03` loads as a Date and dumps back as
 * `2026-09-03T00:00:00.000Z` — silently rewriting keys the edit never
 * touched. The core schema keeps such values as strings and round-trips
 * them unchanged.
 */
const FRONTMATTER_YAML = { schema: yaml.CORE_SCHEMA } as const;

/** Parse a frontmatter block. Returns undefined for an empty block. */
export function parseFrontmatterYaml(source: string): unknown {
  return yaml.load(source, FRONTMATTER_YAML);
}

/** Serialize frontmatter, trimmed so it can be assigned to an mdast yaml node. */
export function dumpFrontmatterYaml(data: unknown): string {
  return yaml.dump(data, FRONTMATTER_YAML).trimEnd();
}

/**
 * Merge `patch` into an existing frontmatter block and serialize the result.
 *
 * A block that does not parse to an object (empty, or plain scalar) is
 * treated as absent, so the patch alone is returned.
 */
export function mergeFrontmatterYaml(
  existingSource: string,
  patch: Record<string, unknown>,
): string {
  const existing = parseFrontmatterYaml(existingSource);
  const merged = Object.assign(
    {},
    typeof existing === "object" && existing !== null ? existing : {},
    patch,
  );
  return dumpFrontmatterYaml(merged);
}
