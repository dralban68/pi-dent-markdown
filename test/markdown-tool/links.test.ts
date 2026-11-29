import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupRoots, tempDir, write } from "./support.ts";
import { markdownRuntime, type MarkdownRuntime, type ToolResult } from "../../lib/markdown-tool.ts";

/**
 * specs/markdown-tool.md#action-links and #link-targets: the items of a call
 * against a real directory, so a destination's target file is there — or is
 * not, and gets its verdict.
 */

/** Run links on `doc.md` in a fresh directory that holds it and its siblings. */
async function run(
  source: string,
  params: Record<string, unknown> = {},
  siblings: Record<string, string> = {},
  parseBudgetMs?: number,
): Promise<ToolResult> {
  const root = tempDir();
  try {
    write(root, "doc.md", source);
    for (const [name, text] of Object.entries(siblings)) write(root, name, text);
    const instance: MarkdownRuntime =
      parseBudgetMs === undefined ? markdownRuntime() : markdownRuntime({ parseBudgetMs });
    return await instance.execute({
      params: { action: "links", path: "doc.md", ...params },
      cwd: root,
      signal: undefined,
    });
  } finally {
    cleanupRoots();
  }
}
const textOf = (result: ToolResult): string =>
  result.content[0]?.type === "text" ? result.content[0].text : "";
const revision = (text: string): string =>
  createHash("sha256").update(new TextEncoder().encode(text)).digest("hex").slice(0, 8);

test("links returns all seven kinds, reference forms, URI/email and GFM autolinks exactly", async () => {
  const source =
    "[inline](u) ![img](i) [full][id] [collapsed][] [shortcut] ![full image][id] <https://x.test> <a@b.test>\n\n[id]: target\n[collapsed]: c\n[shortcut]: s\n[unused]: unused\n\n[missing][absent] ![missing image][absent-image]";
  const result = await run(source, {}, { u: "", i: "", target: "", c: "", s: "", unused: "" });
  const details = result.details as {
    action: string;
    path: string;
    revision: string;
    scope: string;
    total: number;
    offset: number;
    more: boolean;
    broken: number;
    items: Array<Record<string, unknown>>;
  };
  assert.deepEqual(Object.keys(details).toSorted(), [
    "action",
    "broken",
    "items",
    "more",
    "offset",
    "path",
    "revision",
    "scope",
    "total",
  ]);
  assert.equal(details.action, "links");
  assert.equal(details.path.endsWith("/doc.md"), true);
  assert.equal(details.revision, revision(source));
  assert.equal(details.scope, "(document)");
  assert.equal(details.total, details.items.length);
  assert.equal(details.offset, 0);
  assert.equal(details.more, false);
  assert.equal(details.broken, 0);
  assert.deepEqual(details.items, [
    { line: 1, kind: "link", destination: "u", text: "inline" },
    { line: 1, kind: "image", destination: "i", text: "img" },
    { line: 1, kind: "reference", destination: "target", label: "id", text: "full" },
    { line: 1, kind: "reference", destination: "c", label: "collapsed" },
    { line: 1, kind: "reference", destination: "s", label: "shortcut" },
    { line: 1, kind: "image-reference", destination: "target", label: "id", text: "full image" },
    { line: 1, kind: "autolink", destination: "https://x.test" },
    { line: 1, kind: "autolink", destination: "a@b.test" },
    { line: 6, kind: "unused-definition", destination: "unused", label: "unused" },
    { line: 8, kind: "undefined-reference", label: "absent", text: "missing" },
    { line: 8, kind: "undefined-reference", label: "absent-image", text: "missing image" },
  ]);
  assert.equal(
    textOf(result),
    `doc.md · (document) · 11 items · revision ${revision(source)}\n1 link u · inline\n1 image i · img\n1 reference target [id] · full\n1 reference c [collapsed]\n1 reference s [shortcut]\n1 image-reference target [id] · full image\n1 autolink https://x.test\n1 autolink a@b.test\n6 unused-definition unused [unused]\n8 undefined-reference [absent] · missing\n8 undefined-reference [absent-image] · missing image`,
  );
});

test("links decodes escaped and entity destinations, strips angle brackets, and preserves empty destinations", async () => {
  const source = String.raw`[escape](<a\(b\)>) [entity](a&amp;b) [empty](<>)`;
  const result = await run(source, {}, { "a(b)": "", "a&b": "" });
  const details = result.details as { items: Array<Record<string, unknown>> };
  assert.deepEqual(details.items, [
    { line: 1, kind: "link", destination: "a(b)", text: "escape" },
    { line: 1, kind: "link", destination: "a&b", text: "entity" },
    { line: 1, kind: "link", destination: "", text: "empty" },
  ]);
  assert.equal(
    textOf(result),
    `doc.md · (document) · 3 items · revision ${revision(source)}\n1 link a(b) · escape\n1 link a&b · entity\n1 link <> · empty`,
  );
});

test("links flattens raw label/text whitespace and controls, truncates at 60 UTF-16 units, and orders nested links", async () => {
  const long = "😀".repeat(40);
  const source = `[outer ![${long}](img)](link)\n\n[x  \n y\\\nz](d)`;
  const result = await run(source, {}, { img: "", link: "", d: "" });
  const details = result.details as { items: Array<Record<string, unknown>> };
  assert.deepEqual(details.items, [
    { line: 1, kind: "link", destination: "link", text: `${`outer ![${long}`.slice(0, 60)}…` },
    { line: 1, kind: "image", destination: "img", text: `${long.slice(0, 60)}…` },
    { line: 3, kind: "link", destination: "d", text: "x y\\ z" },
  ]);
});

test("links scopes section/preamble, excludes frontmatter and BOM, and resolves globally defined links", async () => {
  const source =
    "\uFEFF---\ntitle: '[meta](no)'\n---\n[preamble][outside]\n\n# One\n[inside][outside]\n\n# Two\n[out][unused]\n\n[outside]: yes\n[unused]: no";
  const preamble = await run(source, { section: "(preamble)" }, { yes: "" });
  assert.deepEqual((preamble.details as { items: unknown[] }).items, [
    { line: 4, kind: "reference", destination: "yes", label: "outside", text: "preamble" },
  ]);
  assert.equal(
    textOf(preamble),
    `doc.md · (preamble) · 1 items · revision ${revision(source)}\n4 reference yes [outside] · preamble`,
  );
  const section = await run(source, { section: "One" }, { yes: "" });
  assert.equal((section.details as { scope: string }).scope, "One");
  assert.deepEqual((section.details as { items: Array<Record<string, unknown>> }).items, [
    { line: 7, kind: "reference", destination: "yes", label: "outside", text: "inside" },
  ]);
  const whole = await run(source);
  assert.equal(
    (whole.details as { items: Array<Record<string, unknown>> }).items.some(
      (item) => item.kind === "unused-definition" && item.label === "outside",
    ),
    false,
  );
  const absent = await run("# Heading\n[link](x)", { section: "(preamble)" });
  assert.equal(textOf(absent), "doc.md has no preamble");
  assert.equal(absent.isError, true);
});

test("links excludes code and raw HTML, supports multiline missing labels, and ignores unmatched shortcut text", async () => {
  const source =
    "`[code](x)`\n\n```md\n[y](z)\n```\n\n<div>[html](x)</div>\n\n[missing][\n  multi\n]\n\n[unmatched] `backtick\n\n[explicit][nope]";
  const result = await run(source);
  const items = (result.details as { items: Array<Record<string, unknown>> }).items;
  assert.deepEqual(items, [
    { line: 9, kind: "undefined-reference", label: "multi", text: "missing" },
    { line: 15, kind: "undefined-reference", label: "nope", text: "explicit" },
  ]);
});

test("links respects duplicate definitions, usage outside scope, and definition items", async () => {
  const source =
    "# Used\n[x][id]\n\n# Else\n[outside] [other]\n\n[id]: first\n[id]: second\n[other]: value";
  const section = await run(source, { section: "Used" }, { first: "" });
  assert.deepEqual((section.details as { items: unknown[] }).items, [
    { line: 2, kind: "reference", destination: "first", label: "id", text: "x" },
  ]);
  const whole = await run(source);
  const all = (whole.details as { items: Array<Record<string, unknown>> }).items;
  assert.equal(
    all.some((item) => item.kind === "unused-definition" && item.label === "other"),
    false,
  );
  assert.equal(
    all.some((item) => item.kind === "unused-definition" && item.label === "id"),
    true,
  );
});

test("links reports empty results, empty-scope offsets, and paged complete results", async () => {
  const none = await run("plain text");
  assert.equal(
    textOf(none),
    `doc.md · (document) · 0 items · revision ${revision("plain text")}\n(no items)`,
  );
  const emptyPage = await run("plain text", { offset: 1 });
  assert.equal(textOf(emptyPage), "offset 1 is past the last item (0 items)");
  const source = "[a](a) [b](b) [c](c)";
  const first = await run(source, { limit: 2 }, { a: "", b: "", c: "" });
  assert.equal(
    textOf(first),
    `doc.md · (document) · 3 items · revision ${revision(source)}\n1 link a · a\n1 link b · b\nMore items follow: repeat the call with offset: 2`,
  );
  assert.deepEqual((first.details as { items: unknown[] }).items, [
    { line: 1, kind: "link", destination: "a", text: "a" },
    { line: 1, kind: "link", destination: "b", text: "b" },
  ]);
  const second = await run(source, { offset: 2 }, { a: "", b: "", c: "" });
  assert.equal(
    textOf(second),
    `doc.md · (document) · 3 items · revision ${revision(source)}\n1 link c · c`,
  );
  assert.equal(
    textOf(await run("[a](a)", { offset: 1 }, { a: "" })),
    "offset 1 is past the last item (1 items)",
  );
});

test("links validates unsupported fields and checks 6, 8, and 10 before file access", async () => {
  for (const [params, expected] of [
    [{ depth: 2 }, "depth is not valid for action links"],
    [{ section: "" }, "section must be a non-empty string"],
    [{ offset: -1 }, "offset must be a non-negative integer"],
    [{ offset: 1.5 }, "offset must be a non-negative integer"],
    [{ limit: 0 }, "limit must be an integer from 1 to 500"],
    [{ limit: 501 }, "limit must be an integer from 1 to 500"],
  ] as const) {
    const result = await run("[a](x)", params);
    assert.equal(result.isError, true);
    assert.equal(textOf(result), expected);
    assert.deepEqual(result.details, {});
  }
});

test("links inventories GFM literal autolinks and collapsed and shortcut image references", async () => {
  const source =
    "www.example.com, https://example.com/a). user@example.com\n![collapsed][] ![shortcut] [missing][] ![missing-image][]\n\n[collapsed]: c.md\n[shortcut]: s.md";
  const result = await run(source);
  assert.deepEqual((result.details as { items: unknown[] }).items, [
    { line: 1, kind: "autolink", destination: "www.example.com" },
    { line: 1, kind: "autolink", destination: "https://example.com/a" },
    { line: 1, kind: "autolink", destination: "user@example.com" },
    {
      line: 2,
      kind: "image-reference",
      destination: "c.md",
      label: "collapsed",
      broken: 'target "c.md" not found',
    },
    {
      line: 2,
      kind: "image-reference",
      destination: "s.md",
      label: "shortcut",
      broken: 'target "s.md" not found',
    },
    { line: 2, kind: "undefined-reference", label: "missing" },
    { line: 2, kind: "undefined-reference", label: "missing-image" },
  ]);
});

test("links preserves raw markup, flattens controls, and cuts both text and labels", async () => {
  const label = "L".repeat(61);
  const source = `[*raw* &amp; \\*\u0001\u0085text][${label}]\n\n[${label}]: <a&#x26;b>\n[unused${label}]: <>`;
  const result = await run(source, {}, { "a&b": "" });
  assert.deepEqual((result.details as { items: unknown[] }).items, [
    {
      line: 1,
      kind: "reference",
      destination: "a&b",
      label: "L".repeat(60) + "…",
      text: "*raw* &amp; \\* text",
    },
    {
      line: 4,
      kind: "unused-definition",
      destination: "",
      label: ("unused" + label).slice(0, 60) + "…",
    },
  ]);
});

test("links preserves brackets inside inline markup and inventories image descriptions", async () => {
  const source =
    '[a `]` <span title="[x]"> b](url)\n![a [b](foo]bar) ![nested][id]](img)\n\n[id]: nested.md';
  const result = await run(source, {}, { url: "", img: "", "foo]bar": "" });
  assert.deepEqual((result.details as { items: unknown[] }).items, [
    { line: 1, kind: "link", destination: "url", text: 'a `]` <span title="[x]"> b' },
    { line: 2, kind: "image", destination: "img", text: "a [b](foo]bar) ![nested][id]" },
    { line: 2, kind: "link", destination: "foo]bar", text: "b" },
    {
      line: 2,
      kind: "image-reference",
      destination: "nested.md",
      label: "id",
      text: "nested",
      broken: 'target "nested.md" not found',
    },
  ]);
});

test("links matches normalized labels and finds missing escaped and quoted multiline labels", async () => {
  const source =
    "[full][Straße]\n\n[STRASSE]: first.md\n[Straße]: duplicate.md\n\n[x][a\\[b\\]]\n\n> [quote][multi\n> label]";
  const result = await run(source);
  assert.deepEqual((result.details as { items: unknown[] }).items, [
    {
      line: 1,
      kind: "reference",
      destination: "first.md",
      label: "Straße",
      text: "full",
      broken: 'target "first.md" not found',
    },
    {
      line: 4,
      kind: "unused-definition",
      destination: "duplicate.md",
      label: "Straße",
      broken: 'target "duplicate.md" not found',
    },
    { line: 6, kind: "undefined-reference", label: "a\\[b\\]", text: "x" },
    { line: 8, kind: "undefined-reference", label: "multi > label", text: "quote" },
  ]);
});

test("links observes abort and parse-budget failures", async () => {
  const controller = new AbortController();
  controller.abort();
  const root = tempDir();
  try {
    write(root, "doc.md", "[a](x)");
    const aborted = await markdownRuntime().execute({
      params: { action: "links", path: "doc.md" },
      cwd: root,
      signal: controller.signal,
    });
    assert.equal(aborted.isError, true);
    assert.equal(textOf(aborted), "Markdown aborted");
  } finally {
    cleanupRoots();
  }
  const budget = await run("[a](x)", {}, {}, 0);
  assert.equal(budget.isError, true);
  assert.equal(
    textOf(budget),
    "doc.md could not be parsed within 0 ms; Markdown cannot handle this file",
  );
});

test("specs/markdown-tool.md#link-targets: a relative target that exists passes, a missing one gets its verdict", async () => {
  const source = "[a](x.md) [b](missing.md)";
  const result = await run(source, {}, { "x.md": "target" });
  assert.equal(
    textOf(result),
    `doc.md · (document) · 2 items · revision ${revision(source)}\n1 link x.md · a\n1 link missing.md · b · target "missing.md" not found`,
  );
  const details = result.details as { broken: number; items: Array<Record<string, unknown>> };
  assert.equal(details.broken, 1);
  assert.equal("broken" in (details.items[0] ?? {}), false);
  assert.equal(details.items[1]?.broken, 'target "missing.md" not found');
});

test("specs/markdown-tool.md#link-targets: a same-document fragment names a heading id, and a missing one gets its verdict", async () => {
  const source = "# Intro {#intro}\n\n[ok](#intro) [bad](#nope)";
  const result = await run(source);
  assert.deepEqual((result.details as { items: unknown[] }).items, [
    { line: 3, kind: "link", destination: "#intro", text: "ok" },
    {
      line: 3,
      kind: "link",
      destination: "#nope",
      text: "bad",
      broken: 'no heading "#nope" in (document)',
    },
  ]);
  assert.equal((result.details as { broken: number }).broken, 1);
});

test("specs/markdown-tool.md#link-targets: a cross-file fragment names a heading id of the target file", async () => {
  const source = "[ok](target.md#a) [bad](target.md#z)";
  const result = await run(source, {}, { "target.md": "# A {#a}\n\ntext" });
  assert.deepEqual((result.details as { items: unknown[] }).items, [
    { line: 1, kind: "link", destination: "target.md#a", text: "ok" },
    {
      line: 1,
      kind: "link",
      destination: "target.md#z",
      text: "bad",
      broken: 'no heading "#z" in target.md',
    },
  ]);
  assert.equal((result.details as { broken: number }).broken, 1);
});

test("specs/markdown-tool.md#link-targets: external destinations and autolinks are never checked", async () => {
  const source = String.raw`[x](https://example.com/a) [y](mailto:a@b.c) [w](C:\docs\x.md) www.example.com`;
  const result = await run(source);
  const details = result.details as { broken: number; items: Array<Record<string, unknown>> };
  assert.equal(details.broken, 0);
  for (const item of details.items) assert.equal("broken" in item, false);
});

test("specs/markdown-tool.md#link-targets: a target with no fragment need only exist", async () => {
  const root = tempDir();
  try {
    write(root, "doc.md", "[d](sub) [f](fifo) [b](bin.dat) [big](big.md)");
    mkdirSync(join(root, "sub"));
    execSync(`mkfifo ${JSON.stringify(join(root, "fifo"))}`);
    writeFileSync(join(root, "bin.dat"), Uint8Array.of(0xff));
    writeFileSync(join(root, "big.md"), Buffer.alloc(4194305).toString("latin1"));
    const result = await markdownRuntime().execute({
      params: { action: "links", path: "doc.md" },
      cwd: root,
      signal: undefined,
    });
    const details = result.details as { broken: number; items: Array<Record<string, unknown>> };
    assert.equal(details.broken, 0);
    for (const item of details.items) assert.equal("broken" in item, false);
  } finally {
    cleanupRoots();
  }
});

test("specs/markdown-tool.md#link-targets: a fragment read of a target that is no file gets its verdict", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("chmod cannot block reads for root");
    return;
  }
  const root = tempDir();
  try {
    write(root, "doc.md", "[d](sub#a) [f](fifo#a) [b](bin.dat#a) [big](big.md#a) [l](locked.md#a)");
    mkdirSync(join(root, "sub"));
    execSync(`mkfifo ${JSON.stringify(join(root, "fifo"))}`);
    writeFileSync(join(root, "bin.dat"), Uint8Array.of(0xff));
    writeFileSync(join(root, "big.md"), Buffer.alloc(4194305).toString("latin1"));
    writeFileSync(join(root, "locked.md"), "text");
    chmodSync(join(root, "locked.md"), 0o000);
    const result = await markdownRuntime().execute({
      params: { action: "links", path: "doc.md" },
      cwd: root,
      signal: undefined,
    });
    const verdictOf = (destination: string): unknown =>
      (result.details as { items: Array<Record<string, unknown>> }).items.find(
        (item) => item.destination === destination,
      )?.broken;
    assert.equal(verdictOf("sub#a"), 'cannot read target "sub": EISDIR');
    assert.equal(verdictOf("fifo#a"), 'target "fifo" is not a regular file');
    assert.equal(verdictOf("bin.dat#a"), 'target "bin.dat" is not UTF-8 text');
    assert.equal(verdictOf("big.md#a"), 'target "big.md" is over the file size limit');
    assert.equal(verdictOf("locked.md#a"), 'cannot read target "locked.md": EACCES');
    assert.equal((result.details as { broken: number }).broken, 5);
  } finally {
    cleanupRoots();
  }
});

test("specs/markdown-tool.md#link-targets: two spellings of one target each name their own path", async () => {
  const result = await run("[a](./missing.md#x) [b](missing.md#y)");
  const details = result.details as { items: Array<Record<string, unknown>> };
  assert.equal(details.items[0]?.broken, 'target "./missing.md" not found');
  assert.equal(details.items[1]?.broken, 'target "missing.md" not found');
});

test("specs/markdown-tool.md#link-targets: an autolink is never checked, alone or beside a link with its text", async () => {
  const result = await run("[x](www.example.com) www.example.com");
  const details = result.details as { broken: number; items: Array<Record<string, unknown>> };
  assert.equal(details.broken, 1);
  assert.equal(details.items[0]?.broken, 'target "www.example.com" not found');
  assert.equal("broken" in (details.items[1] ?? {}), false);
  assert.match(textOf(result), /1 autolink www\.example\.com$/);
});

test("specs/markdown-tool.md#link-targets: a target path is cut at a query and percent-decoded, and one with two slashes is never checked", async () => {
  const source = "[q](target.md?plain=1) [p](my%20file.md) [s](//host/x.md)";
  const result = await run(source, {}, { "target.md": "", "my file.md": "" });
  const details = result.details as { broken: number; items: Array<Record<string, unknown>> };
  assert.equal(details.broken, 0);
  for (const item of details.items) assert.equal("broken" in item, false);
});

test("specs/markdown-tool.md#link-targets: verdicts cover every item, shown or not", async () => {
  const paged = await run("[a](ma) [b](mb)", { limit: 1 });
  const pagedDetails = paged.details as { broken: number; items: Array<Record<string, unknown>> };
  assert.equal(pagedDetails.broken, 2);
  assert.equal(pagedDetails.items[0]?.broken, 'target "ma" not found');
  assert.equal(
    textOf(paged),
    `doc.md · (document) · 2 items · revision ${revision("[a](ma) [b](mb)")}\n1 link ma · a · target "ma" not found\nMore items follow: repeat the call with offset: 1`,
  );
});

test("specs/markdown-tool.md#link-targets: destinations beyond the first 50 are unchecked and reported before More items follow", async () => {
  const source = Array.from({ length: 52 }, (_, i) => `[a${i}](m${i}.md)`).join(" ");
  const capped = await run(source, { limit: 1 });
  assert.equal(
    textOf(capped),
    `doc.md · (document) · 52 items · revision ${revision(source)}\n1 link m0.md · a0 · target "m0.md" not found\n2 targets were not checked: the call checks at most 50 unique targets\nMore items follow: repeat the call with offset: 1`,
  );
  assert.equal((capped.details as { broken: number }).broken, 50);
});

test("specs/markdown-tool.md#link-targets: a fragment may name a heading's slug", async () => {
  const source = "# Some Heading Here\n\n[ok](#some-heading-here) [gone](#some-heading)";
  const result = await run(source);
  const details = result.details as { items: Array<Record<string, unknown>> };
  assert.equal("broken" in (details.items[0] ?? {}), false);
  assert.equal((details.items[1] ?? {}).broken, 'no heading "#some-heading" in (document)');
});

test("specs/markdown-tool.md#link-targets: slugs carry the suffixes read resolves", async () => {
  const source =
    "## Repeat\n\nt\n\n## Repeat\n\nt\n\n## Repeat\n\nt\n\n[one](#repeat-1) [two](#repeat-2) [three](#repeat-3)";
  const result = await run(source);
  const details = result.details as { items: Array<Record<string, unknown>> };
  assert.equal("broken" in (details.items[0] ?? {}), false);
  assert.equal("broken" in (details.items[1] ?? {}), false);
  assert.equal((details.items[2] ?? {}).broken, 'no heading "#repeat-3" in (document)');
});

test("specs/markdown-tool.md#link-targets: a slug keeps code-span text, digits, and non-ASCII letters", async () => {
  const source =
    "# `__init__` method\n\n# 2026 Plan\n\nx\n\n# Café\n\ny\n\n[m](#__init__-method) [p](#2026-plan) [c](#café)";
  const result = await run(source);
  const details = result.details as { items: Array<Record<string, unknown>>; broken: number };
  assert.deepEqual(
    details.items.map((item) => item.destination),
    ["#__init__-method", "#2026-plan", "#café"],
  );
  assert.equal(details.broken, 0);
  for (const item of details.items) assert.equal("broken" in item, false);
});

test("specs/markdown-tool.md#link-targets: links and read name the same section when a heading's text is itself a fragment", async () => {
  const source = "# Foo\n\nt\n\n# #foo\n\nt\n\n[go](#foo) [two](#foo-1)";
  const result = await run(source);
  const details = result.details as { items: Array<Record<string, unknown>>; broken: number };
  assert.deepEqual(
    details.items.map((item) => item.destination),
    ["#foo", "#foo-1"],
  );
  assert.equal(details.broken, 0);
});

test("specs/markdown-tool.md#parsing: a heading whose slug is empty registers none", async () => {
  const result = await run("# !!!\n\nt\n\n[x](#)");
  const details = result.details as { items: Array<Record<string, unknown>> };
  assert.equal((details.items[0] ?? {}).broken, 'no heading "#" in (document)');
});
