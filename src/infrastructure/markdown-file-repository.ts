import type { Root } from "mdast";
import type { IMarkdownRepository } from "../domain/interfaces/markdown-repository.js";
import type { IFileSystemAdapter } from "../domain/interfaces/file-system-adapter.js";
import {
  dumpFrontmatterYaml,
  mergeFrontmatterYaml,
  parseFrontmatterYaml,
} from "../domain/value-objects/index.js";
import type { MarkdownPipeline } from "../use-cases/markdown-pipeline.js";

/**
 * Reads/writes markdown notes via the file system and remark AST pipeline.
 *
 * Composes {@link IFileSystemAdapter} (I/O) with {@link MarkdownPipeline}
 * (parsing/serializing) behind the {@link IMarkdownRepository} port.
 */
export class MarkdownFileRepository implements IMarkdownRepository {
  constructor(
    private readonly fsAdapter: IFileSystemAdapter,
    private readonly pipeline: MarkdownPipeline,
  ) {}

  async getAstByPath(filePath: string): Promise<Root> {
    const content = await this.fsAdapter.readNote(filePath);
    return this.pipeline.parse(content);
  }

  async readFrontmatter(filePath: string): Promise<Record<string, unknown>> {
    const tree = await this.getAstByPath(filePath);
    const yamlNode = tree.children.find((n) => n.type === "yaml");
    if (!yamlNode || yamlNode.type !== "yaml") {
      return {};
    }
    const data = parseFrontmatterYaml(yamlNode.value);
    if (typeof data !== "object" || data === null) {
      return {};
    }
    return data as Record<string, unknown>;
  }

  async updateFrontmatter(
    filePath: string,
    dataToMerge: Record<string, unknown>,
  ): Promise<void> {
    const source = await this.fsAdapter.readNote(filePath);
    const tree = this.pipeline.parse(source);
    const yamlNode = tree.children.find((n) => n.type === "yaml");

    if (yamlNode && yamlNode.type === "yaml") {
      yamlNode.value = mergeFrontmatterYaml(yamlNode.value, dataToMerge);
    } else {
      tree.children.unshift({
        type: "yaml",
        value: dumpFrontmatterYaml(dataToMerge),
      });
    }

    const result = this.pipeline.stringify(tree);
    await this.fsAdapter.writeNote(filePath, result, true);
  }
}
