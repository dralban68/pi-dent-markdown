/** Link inventory and target checking (specs/markdown-tool.md#action-links), run only in the worker. */
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fromMarkdown, type Extension } from "mdast-util-from-markdown";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmAutolinkLiteral } from "micromark-extension-gfm-autolink-literal";
import { gfmAutolinkLiteralFromMarkdown } from "mdast-util-gfm-autolink-literal";
import { normalizeIdentifier } from "micromark-util-normalize-identifier";
import { flattenText } from "./text.ts";
import { errorCode, errorMessage } from "./util.ts";
import {
  analyzeDocument,
  decodeMarkdown,
  idAttributeOf,
  slugOf,
  MARKDOWN_MAX_BYTES,
  splitLines,
  type DocModel,
} from "./markdown-document.ts";

interface Node {
  type: string;
  children?: Node[] | undefined;
  position?:
    | { start: { line: number; offset?: number | undefined }; end: { offset?: number | undefined } }
    | undefined;
  identifier?: string;
  referenceType?: string;
  url?: string;
}

export interface LinkItem {
  line: number;
  kind: string;
  destination?: string;
  label?: string;
  text?: string;
}

/** mdast normally discards an image description's parsed children when computing alt. */
const imageChildren: Extension = {
  exit: {
    label() {
      const fragment = this.stack[this.stack.length - 1];
      const value = this.resume();
      const node = this.stack[this.stack.length - 1];
      this.data.inReference = true;
      if (node?.type === "image") node.alt = value;
      if (node !== undefined && fragment !== undefined && "children" in fragment) {
        Object.assign(node, { children: fragment.children });
      }
    },
  },
};

function parse(source: string): Node {
  return fromMarkdown(source, {
    extensions: [gfmTable(), gfmAutolinkLiteral()],
    mdastExtensions: [gfmTableFromMarkdown(), gfmAutolinkLiteralFromMarkdown(), imageChildren],
  });
}

function walk(node: Node, visit: (node: Node) => void): void {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

function short(source: string): string {
  const text = flattenText(source);
  return text.length > 60 ? text.slice(0, 60) + "…" : text;
}

/** Candidate labels only; the second parse decides which are actual references. */
function brackets(source: string): Map<number, number> {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (c === "\\") i += 1;
    else if (c === "[") stack.push(i);
    else if (c === "]") {
      const start = stack.pop();
      if (start !== undefined) pairs.set(start, i);
    }
  }
  return pairs;
}

function rawParts(node: Node, raw: string): { text: string; label: string } {
  const start = raw.startsWith("!") ? 1 : 0;
  const origin = node.position?.start.offset ?? 0;
  const lastChild = node.children?.[node.children.length - 1];
  const afterText = lastChild?.position?.end.offset;
  const end =
    afterText === undefined
      ? (brackets(raw).get(start) ?? start)
      : raw.indexOf("]", afterText - origin);
  const text = raw.slice(start + 1, end);
  const label = node.referenceType === "full" ? raw.slice(end + 2, -1) : text;
  return { text, label };
}

/** Matching is document-wide; the caller filters the returned items by their file lines. */
export function documentLinks(source: string, lineOffset: number): LinkItem[] {
  const root = parse(source);
  const definitions = new Map<string, Node>();
  const used = new Set<string>();
  walk(root, (node) => {
    if (node.type === "definition" && node.identifier !== undefined) {
      const key = normalizeIdentifier(node.identifier);
      if (!definitions.has(key)) definitions.set(key, node);
    }
    if (
      (node.type === "linkReference" || node.type === "imageReference") &&
      node.identifier !== undefined
    ) {
      used.add(normalizeIdentifier(node.identifier));
    }
  });
  const found: { offset: number; item: LinkItem }[] = [];
  function collect(node: Node, prefixLength = 0, prefixLines = 0): void {
    const position = node.position;
    const start = position?.start.offset;
    const end = position?.end.offset;
    if (position === undefined || start === undefined || end === undefined || start < prefixLength)
      return;
    const offset = start - prefixLength;
    const raw = source.slice(offset, end - prefixLength);
    const item: LinkItem = { line: position.start.line - prefixLines + lineOffset, kind: "" };
    if (node.type === "link" || node.type === "image") {
      if (prefixLength > 0) return;
      if (node.type === "link" && !raw.startsWith("[")) {
        item.kind = "autolink";
        item.destination = raw.startsWith("<") ? raw.slice(1, -1) : raw;
      } else {
        item.kind = node.type;
        item.destination = node.url ?? "";
        item.text = short(rawParts(node, raw).text);
      }
    } else if (node.type === "linkReference" || node.type === "imageReference") {
      const key = normalizeIdentifier(node.identifier ?? "");
      const definition = definitions.get(key);
      if (prefixLength > 0 && (definition !== undefined || node.referenceType === "shortcut"))
        return;
      const parts = rawParts(node, raw);
      item.kind =
        prefixLength > 0
          ? "undefined-reference"
          : node.type === "linkReference"
            ? "reference"
            : "image-reference";
      if (definition !== undefined) item.destination = definition.url ?? "";
      item.label = short(parts.label);
      if (node.referenceType === "full") item.text = short(parts.text);
    } else if (node.type === "definition") {
      if (prefixLength > 0) return;
      const key = normalizeIdentifier(node.identifier ?? "");
      if (used.has(key) && definitions.get(key) === node) return;
      item.kind = "unused-definition";
      item.destination = node.url ?? "";
      item.label = short(rawParts(node, raw).text);
    } else return;
    found.push({ offset, item });
  }
  walk(root, (node) => collect(node));

  // Only a parser can decide whether a missing reference is Markdown rather than code or HTML.
  const candidates = new Map<string, string>();
  for (const [start, end] of brackets(source)) {
    const rawLabel = source.slice(start + 1, end);
    // Container prefixes occur in the source slice, but are not part of a parsed label.
    for (const label of [rawLabel, rawLabel.replace(/(\r\n|[\r\n])[ \t]*(?:>[ \t]*)+/g, "$1")]) {
      if (
        label.length > 999 ||
        !label.trim() ||
        /(?:^|[^\\])(?:\\\\)*[[\]]/.test(label) ||
        /(?:\r?\n|\r)[ \t]*(?:\r?\n|\r)/.test(label)
      )
        continue;
      const key = normalizeIdentifier(label);
      if (!definitions.has(key)) candidates.set(key, label.replace(/\r\n|[\r\n]/g, " "));
    }
  }
  if (candidates.size > 0) {
    const prefix = [...candidates.values()].map((label) => `[${label}]: /`).join("\n") + "\n\n";
    const prefixLines = prefix.match(/\r\n|[\r\n]/g)?.length ?? 0;
    walk(parse(prefix + source), (node) => collect(node, prefix.length, prefixLines));
  }
  found.sort((a, b) => a.offset - b.offset);
  return found.map(({ item }) => item);
}

// ---------------------------------------------------------------------------
// specs/markdown-tool.md#link-targets: targets
// ---------------------------------------------------------------------------

/** A destination with a scheme is external and is never checked (specs/markdown-tool.md#link-targets). */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** The most unique destinations a call checks (specs/markdown-tool.md#link-targets). */
const TARGET_LIMIT = 50;

/** A target file read as specs/markdown-tool.md#file-access bounds it, or why the read stopped. */
type TargetOutcome = { bytes: Uint8Array } | { overSize: true } | { notRegular: true };

/**
 * What reading a target file for its heading ids gave, cached per resolved path; a failure
 * stays unformatted, so every destination spells its own verdict (specs/markdown-tool.md#link-targets).
 */
type TargetRead = { ids: Set<string> } | { failure: TargetFailure };

/** Why a target file gave no heading ids (specs/markdown-tool.md#link-targets). */
type TargetFailure = "missing" | "notRegular" | "overSize" | "notText" | { code: string };

/**
 * Read a target file without blocking on a FIFO and without reading more than one byte
 * past the size limit (specs/markdown-tool.md#file-access). The worker thread owns the call,
 * so a synchronous read blocks no other call.
 */
function readBoundedSync(path: string): TargetOutcome {
  const handle = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stats = fstatSync(handle);
    if (stats.isDirectory()) throw Object.assign(new Error("is a directory"), { code: "EISDIR" });
    if (!stats.isFile()) return { notRegular: true };
    if (stats.size > MARKDOWN_MAX_BYTES) return { overSize: true };
    const buffer = new Uint8Array(MARKDOWN_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytesRead = readSync(handle, buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MARKDOWN_MAX_BYTES) return { overSize: true };
    return { bytes: buffer.slice(0, length) };
  } finally {
    closeSync(handle);
  }
}

/** The heading ids of a document, by the id attribute of each heading (specs/markdown-tool.md#parsing). */
function idsOf(model: DocModel): Set<string> {
  const ids = new Set<string>();
  const slugCounts = new Map<string, number>();
  for (const section of model.sections) {
    const id = idAttributeOf(section.text)?.id;
    if (id !== undefined) ids.add(id);
    // slug, deduped in document order
    const base = slugOf(section.text);
    if (base !== "") {
      let count = slugCounts.get(base) ?? 0;
      slugCounts.set(base, count + 1);
      let slug = base;
      if (count > 0) slug = `${base}-${count}`;
      // id wins on collision: only add slug if not already an id? spec: id wins; keep set membership
      ids.add(slug);
    }
  }
  return ids;
}

/** The target path of a destination: cut at its first `?`, then percent-decoded, malformed escapes as written (specs/markdown-tool.md#link-targets). */
function targetPathOf(destination: string, hash: number): string {
  const raw = hash < 0 ? destination : destination.slice(0, hash);
  const cut = raw.includes("?") ? raw.slice(0, raw.indexOf("?")) : raw;
  try {
    return decodeURIComponent(cut);
  } catch {
    return cut;
  }
}

/** The verdict of a target that need only exist, or undefined when it does (specs/markdown-tool.md#link-targets). */
function existsVerdict(targetPath: string, directory: string): string | undefined {
  try {
    statSync(resolve(directory, targetPath));
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return `target "${targetPath}" not found`;
    return `cannot read target "${targetPath}": ${code ?? errorMessage(error)}`;
  }
  return undefined;
}

/** The heading ids of a target file, or the verdict of reading it (specs/markdown-tool.md#link-targets). */
function idsFor(targetPath: string, directory: string, cache: Map<string, TargetRead>): TargetRead {
  const absolute = resolve(directory, targetPath);
  const cached = cache.get(absolute);
  if (cached !== undefined) return cached;
  const read = (): TargetRead => {
    let outcome: TargetOutcome;
    try {
      outcome = readBoundedSync(absolute);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return { failure: "missing" };
      return { failure: { code: code ?? errorMessage(error) } };
    }
    if ("notRegular" in outcome) return { failure: "notRegular" };
    if ("overSize" in outcome) return { failure: "overSize" };
    const decoded = decodeMarkdown(outcome.bytes);
    if (decoded === undefined) return { failure: "notText" };
    return { ids: idsOf(analyzeDocument(splitLines(decoded.text))) };
  };
  const result = read();
  cache.set(absolute, result);
  return result;
}

/** The verdict of a failure, with the destination's own target path (specs/markdown-tool.md#link-targets). */
function failureVerdict(failure: TargetFailure, targetPath: string): string {
  if (failure === "missing") return `target "${targetPath}" not found`;
  if (failure === "notRegular") return `target "${targetPath}" is not a regular file`;
  if (failure === "overSize") return `target "${targetPath}" is over the file size limit`;
  if (failure === "notText") return `target "${targetPath}" is not UTF-8 text`;
  return `cannot read target "${targetPath}": ${failure.code}`;
}

/** The verdict of one destination, or undefined when it passes (specs/markdown-tool.md#link-targets). */
function targetVerdict(
  destination: string,
  directory: string,
  own: DocModel,
  cache: Map<string, TargetRead>,
): string | undefined {
  if (SCHEME.test(destination) || destination.startsWith("//")) return undefined;
  const hash = destination.indexOf("#");
  const targetPath = targetPathOf(destination, hash);
  const fragment = hash < 0 ? undefined : destination.slice(hash + 1);
  const where = targetPath === "" ? "(document)" : targetPath;
  if (fragment === undefined) {
    return targetPath === "" ? undefined : existsVerdict(targetPath, directory);
  }
  const found = targetPath === "" ? { ids: idsOf(own) } : idsFor(targetPath, directory, cache);
  if ("failure" in found) return failureVerdict(found.failure, targetPath);
  if (!found.ids.has(fragment)) return `no heading "#${fragment}" in ${where}`;
  return undefined;
}

/** The verdicts of a links call's unique destinations, by destination as written (specs/markdown-tool.md#link-targets). */
export interface TargetChecks {
  /** A verdict per destination that failed; a destination with none passed or was not checked. */
  verdicts: Map<string, string>;
  /** How many unique destinations beyond the first `TARGET_LIMIT` went unchecked. */
  unchecked: number;
}

/** Check a links call's items against their targets, in first-occurrence order (specs/markdown-tool.md#link-targets). */
export function checkTargets(
  items: readonly LinkItem[],
  directory: string,
  own: DocModel,
): TargetChecks {
  const destinations: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.kind === "autolink" || item.destination === undefined) continue;
    if (seen.has(item.destination)) continue;
    seen.add(item.destination);
    destinations.push(item.destination);
  }
  const cache = new Map<string, TargetRead>();
  const verdicts = new Map<string, string>();
  let checked = 0;
  for (const destination of destinations) {
    if (checked >= TARGET_LIMIT) break;
    const verdict = targetVerdict(destination, directory, own, cache);
    if (verdict !== undefined) verdicts.set(destination, verdict);
    checked += 1;
  }
  return { verdicts, unchecked: destinations.length - checked };
}
