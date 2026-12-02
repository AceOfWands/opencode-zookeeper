import { config } from "../config.js";

export interface ToolPart {
  type: "tool";
  tool: string;
  callID: string;
  sessionID: string;
  state: {
    status: string;
    input?: Record<string, unknown>;
    title?: string;
    metadata?: Record<string, unknown>;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function countsFromRecord(value: unknown): { additions: number; deletions: number } | undefined {
  if (!isRecord(value) || typeof value.additions !== "number" || typeof value.deletions !== "number"
    || !Number.isSafeInteger(value.additions) || !Number.isSafeInteger(value.deletions)
    || value.additions < 0 || value.deletions < 0) return undefined;
  return { additions: value.additions, deletions: value.deletions };
}

export function toolCounts(part: ToolPart): { additions: number; deletions: number } | undefined {
  const metadata = part.state.metadata;
  const filediff = countsFromRecord(metadata?.filediff);
  if (filediff) return filediff;
  if (part.tool === "apply_patch" && Array.isArray(metadata?.files) && metadata.files.length) {
    let additions = 0;
    let deletions = 0;
    for (const file of metadata.files) {
      const counts = countsFromRecord(file);
      if (!counts) return undefined;
      additions += counts.additions;
      deletions += counts.deletions;
    }
    if (Number.isSafeInteger(additions) && Number.isSafeInteger(deletions)) return { additions, deletions };
  }
  if (part.tool === "write" && metadata?.exists === false && typeof part.state.input?.content === "string") {
    const content = part.state.input.content.replace(/^\uFEFF/, "");
    const additions = content ? content.split("\n").length - (content.endsWith("\n") ? 1 : 0) : 0;
    return { additions, deletions: 0 };
  }
  return undefined;
}

export function isFinishedFileTool(part: unknown): part is ToolPart {
  if (!isRecord(part) || part.type !== "tool" || typeof part.callID !== "string" || !part.callID
    || typeof part.sessionID !== "string" || typeof part.tool !== "string"
    || !["edit", "write", "apply_patch"].includes(part.tool) || !isRecord(part.state)
    || part.state.status !== "completed") return false;
  return (part.state.input === undefined || isRecord(part.state.input))
    && (part.state.metadata === undefined || isRecord(part.state.metadata))
    && (part.state.title === undefined || typeof part.state.title === "string");
}

export function describeToolEdit(part: ToolPart, includeTitle = true): string {
  const metadata = part.state.metadata;
  const filediff = isRecord(metadata?.filediff) ? metadata.filediff : undefined;
  const title = !includeTitle || (part.tool === "apply_patch" && Array.isArray(metadata?.files))
    ? undefined : part.state.title;
  const file = [filediff?.file, part.state.input?.filePath, metadata?.filepath, title]
    .find(value => typeof value === "string" && value.length > 0);
  const counts = toolCounts(part);
  return `${part.tool}${file ? ` ${file}` : ""}${counts ? ` (+${counts.additions} -${counts.deletions})` : ""}`;
}

export function formatDiff(diff: string): string {
  let inHunk = false;
  return diff.replace(/\r\n/g, "\n").split("\n").flatMap(line => {
    if (line.startsWith("File: ")) {
      inHunk = false;
      return [line];
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      return [];
    }
    if (!inHunk && (/^(Index: |={3,}|--- |\+\+\+ |diff --git )/.test(line))) return [];
    if (line.startsWith("+") || line.startsWith("-")) return [`${line[0]} ${line.slice(1)}`];
    return [line];
  }).join("\n");
}

export function prepareDiffFile(diff: string, filePath: string): { filename: string; buffer: Buffer } | null {
  if (!diff.trim()) return null;
  const formatted = formatDiff(diff);
  if (!formatted.trim()) return null;
  return prepareTextFile(formatted, filePath, ".diff.txt");
}

export function prepareTextFile(text: string, filePath: string, extension = ".txt"): { filename: string; buffer: Buffer } | null {
  const buffer = Buffer.from(text.startsWith("\uFEFF") ? text : `\uFEFF${text}`, "utf8");
  if (buffer.byteLength > config.DIFF_FILE_MAX_KB * 1024) return null;
  const basename = filePath.split(/[\\/]/).pop() || "changes";
  const safeName = basename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "changes";
  return { filename: `${safeName}${extension}`, buffer };
}

export function newFileDiff(content: string): string {
  content = content.replace(/^\uFEFF/, "");
  if (!content) return "";
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (normalized.endsWith("\n")) lines.pop();
  const diff = ["@@", ...lines.map(line => `+${line}`)];
  if (!normalized.endsWith("\n")) diff.push("\\ No newline at end of file");
  return diff.join("\n");
}
