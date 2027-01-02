import assert from "node:assert/strict";
import { test } from "node:test";
import { bytesOf, call, cleanupRoots, revisionOf, runtime, tempDir, write } from "./support.ts";

/**
 * specs/markdown-tool.md#parsing and specs/markdown-tool.md#section-addresses: a heading's
 * trailing `{#<id>}` attribute stays in its text and component, an address matches the heading
 * with or without it, and `#<id>` names the section by its id, its id attribute resolving before
 * any slug matches. A heading without one is named by its slug, allocated over the document.
 * specs/markdown-tool.md#edit-operations: `rename` keeps the attribute.
 */

const SPEC = [
  "# Spec",
  "",
  "## 1. Intro {#intro}",
  "",
  "text",
  "",
  "## 5. Checks {#checks}",
  "",
  "### 5.1 File checks {#file-checks}",
  "",
  "body",
  "",
  "## Odd {#1x}",
  "",
  "## Tight{#tight}",
  "",
].join("\n");

async function addressOf(
  text: string,
  section: string,
): Promise<{ address: unknown; error: string | undefined }> {
  const dir = tempDir();
  try {
    const name = write(dir, "a.md", text);
    const outcome = await call(runtime(), dir, { action: "read", path: name, section });
    return { address: outcome.details.address, error: outcome.isError ? outcome.text : undefined };
  } finally {
    cleanupRoots();
  }
}

async function fragmentOf(
  text: string,
  path: string,
): Promise<{ address: unknown; error: string | undefined }> {
  const dir = tempDir();
  try {
    write(dir, "a.md", text);
    const outcome = await call(runtime(), dir, { action: "read", path });
    return { address: outcome.details.address, error: outcome.isError ? outcome.text : undefined };
  } finally {
    cleanupRoots();
  }
}

async function edit(
  text: string,
  operations: Record<string, unknown>[],
): Promise<{ text: string; isError: boolean; file: string }> {
  const dir = tempDir();
  try {
    const name = write(dir, "a.md", text);
    const instance = runtime();
    const revision = await revisionOf(instance, dir, name);
    const outcome = await call(instance, dir, { action: "edit", path: name, revision, operations });
    return { text: outcome.text, isError: outcome.isError, file: bytesOf(dir, name) };
  } finally {
    cleanupRoots();
  }
}

test("specs/markdown-tool.md#section-addresses: a component matches the heading text without its id attribute, at every step", async () => {
  for (const section of ["5. Checks", "5. checks", "Checks", "5", "5. Checks {#checks}"]) {
    assert.deepEqual(
      await addressOf(SPEC, section),
      { address: "Spec > 5. Checks {#checks}", error: undefined },
      section,
    );
  }
});

test("specs/markdown-tool.md#section-addresses: ancestors match without their id attribute too", async () => {
  assert.deepEqual(await addressOf(SPEC, "5. Checks > 5.1 File checks"), {
    address: "Spec > 5. Checks {#checks} > 5.1 File checks {#file-checks}",
    error: undefined,
  });
});

test("specs/markdown-tool.md#section-addresses: an id component names the section whose heading holds that id", async () => {
  assert.deepEqual(await addressOf(SPEC, "#file-checks"), {
    address: "Spec > 5. Checks {#checks} > 5.1 File checks {#file-checks}",
    error: undefined,
  });
  assert.deepEqual(await addressOf(SPEC, "Spec > #intro"), {
    address: "Spec > 1. Intro {#intro}",
    error: undefined,
  });
  const missing = await addressOf(SPEC, "#missing");
  assert.match(missing.error ?? "", /^no section "#missing" in /);
});

test("specs/markdown-tool.md#parsing: an id that starts with a digit, or a {#…} not after a space, is no id attribute", async () => {
  assert.match((await addressOf(SPEC, "Odd")).error ?? "", /^no section "Odd"/);
  assert.match((await addressOf(SPEC, "#1x")).error ?? "", /^no section "#1x"/);
  assert.match((await addressOf(SPEC, "Tight")).error ?? "", /^no section "Tight"/);
  assert.match((await addressOf(SPEC, "#tight")).error ?? "", /^no section "#tight"/);
});

test("specs/markdown-tool.md#parsing: an outline shows the id attribute in the entry line", async () => {
  const dir = tempDir();
  try {
    const name = write(dir, "a.md", SPEC);
    const outcome = await call(runtime(), dir, { action: "outline", path: name, depth: 3 });
    assert.equal(outcome.isError, false, outcome.text);
    assert.equal(
      outcome.lines.includes("7-11 ## 5. Checks {#checks} (5 lines)"),
      true,
      outcome.text,
    );
    assert.equal(
      outcome.lines.includes("9-11 ### 5.1 File checks {#file-checks} (3 lines)"),
      true,
      outcome.text,
    );
  } finally {
    cleanupRoots();
  }
});

test("specs/markdown-tool.md#edit-operations: rename keeps the id attribute unless the new text brings its own", async () => {
  const kept = await edit(SPEC, [{ op: "rename", section: "5. Checks", heading: "Verification" }]);
  assert.equal(kept.isError, false, kept.text);
  assert.equal(kept.file.includes("## 5. Verification {#checks}\n"), true, kept.file);
  const replaced = await edit(SPEC, [
    { op: "rename", section: "#checks", heading: "Verification {#verify}" },
  ]);
  assert.equal(replaced.isError, false, replaced.text);
  assert.equal(replaced.file.includes("## 5. Verification {#verify}\n"), true, replaced.file);
});

test("specs/markdown-tool.md#section-addresses: an id component is exempt from the renumbering collision", async () => {
  const text = ["# D", "", "## 1. A {#a}", "", "## 2. B {#b}", ""].join("\n");
  const move = { op: "move", section: "1. A", position: "after", at: "2. B" };
  const byNumber = await edit(text, [move, { op: "rename", section: "2", heading: "Alpha" }]);
  assert.equal(byNumber.isError, true);
  assert.match(byNumber.text, /now names D > 2\. A \{#a\}, renumbered by operation 0/);
  const byId = await edit(text, [move, { op: "rename", section: "#a", heading: "Alpha" }]);
  assert.equal(byId.isError, false, byId.text);
  assert.equal(byId.file, ["# D", "", "## 1. B {#b}", "", "## 2. Alpha {#a}", ""].join("\n"));
});

test("specs/markdown-tool.md#section-addresses: an id attribute resolves before any slug matches", async () => {
  // The plain heading comes first, and a third heading's text is itself `#foo`: an allocator that
  // reserved ids in encounter order, or matched the fragment by heading text, would fail these.
  const text = ["# Foo", "", "t", "", "# Alias {#foo}", "", "t", "", "# #foo", "", "t", ""].join(
    "\n",
  );
  assert.deepEqual(await fragmentOf(text, "a.md#foo"), {
    address: "Alias {#foo}",
    error: undefined,
  });
  assert.deepEqual(await addressOf(text, "#foo"), { address: "Alias {#foo}", error: undefined });
  // The explicit id is issued before any slug, so the plain heading's slug takes the suffix.
  assert.deepEqual(await fragmentOf(text, "a.md#alias"), {
    address: "Alias {#foo}",
    error: undefined,
  });
  assert.deepEqual(await fragmentOf(text, "a.md#foo-1"), { address: "Foo", error: undefined });
  assert.deepEqual(await fragmentOf(text, "a.md#foo-2"), { address: "#foo", error: undefined });
});

test("specs/markdown-tool.md#parsing: a heading without an id attribute is named by its slug", async () => {
  const text = ["# Plain", "", "text", ""].join("\n");
  assert.deepEqual(await addressOf(text, "#plain"), { address: "Plain", error: undefined });
  assert.deepEqual(await fragmentOf(text, "a.md#plain"), { address: "Plain", error: undefined });
});

test("specs/markdown-tool.md#parsing: slugs are allocated in document order with -1, -2 suffixes", async () => {
  const repeats = [
    "## Repeat",
    "",
    "t",
    "",
    "## Repeat",
    "",
    "t",
    "",
    "## Repeat",
    "",
    "t",
    "",
  ].join("\n");
  assert.deepEqual(await fragmentOf(repeats, "a.md#repeat"), {
    address: "Repeat",
    error: undefined,
  });
  assert.deepEqual(await fragmentOf(repeats, "a.md#repeat-1"), {
    address: "Repeat [2]",
    error: undefined,
  });
  assert.deepEqual(await fragmentOf(repeats, "a.md#repeat-2"), {
    address: "Repeat [3]",
    error: undefined,
  });
  assert.match(
    (await fragmentOf(repeats, "a.md#repeat-3")).error ?? "",
    /^no section "#repeat-3" in /,
  );
  // A string an earlier heading holds is skipped and re-suffixed.
  const mixed = ["## Foo", "", "t", "", "## Foo-1", "", "t", "", "## Foo", "", "t", ""].join("\n");
  assert.deepEqual(await fragmentOf(mixed, "a.md#foo"), { address: "Foo", error: undefined });
  assert.deepEqual(await fragmentOf(mixed, "a.md#foo-1"), { address: "Foo-1", error: undefined });
  assert.deepEqual(await fragmentOf(mixed, "a.md#foo-2"), { address: "Foo [2]", error: undefined });
});

test("specs/markdown-tool.md#parsing: a code span keeps its text in the slug", async () => {
  const text = ["# `__init__` method", "", "t", ""].join("\n");
  assert.deepEqual(await fragmentOf(text, "a.md#__init__-method"), {
    address: "`__init__` method",
    error: undefined,
  });
});

test("specs/markdown-tool.md#section-addresses: a fragment may start with a digit or hold non-ASCII letters", async () => {
  const text = ["# 2026 Plan", "", "x", "", "# Café", "", "y", ""].join("\n");
  assert.deepEqual(await fragmentOf(text, "a.md#2026-plan"), {
    address: "2026 Plan",
    error: undefined,
  });
  assert.deepEqual(await addressOf(text, "#café"), { address: "Café", error: undefined });
  assert.deepEqual(await fragmentOf(text, "a.md#café"), { address: "Café", error: undefined });
});

test("specs/markdown-tool.md#section-addresses: two headings with the same id attribute stay ambiguous", async () => {
  const text = ["# A {#dup}", "", "t", "", "# B {#dup}", "", "t", ""].join("\n");
  const outcome = await addressOf(text, "#dup");
  assert.match(outcome.error ?? "", /^section "#dup" matches 2 sections in /);
});

test("specs/markdown-tool.md#section-addresses: a bare id names the section whose heading holds it", async () => {
  const text = [
    "# D",
    "",
    "## 4. Rules {#session-rules}",
    "",
    "### 4.1 More {#more-rules}",
    "",
  ].join("\n");
  const rules = "D > 4. Rules {#session-rules}";
  const more = `${rules} > 4.1 More {#more-rules}`;
  for (const [section, address] of [
    ["session-rules", rules],
    ["D > session-rules", rules],
    ["session-rules > 4.1", more],
    ["session-rules > more-rules", more],
    ["#session-rules > more-rules", more],
    ["#session-rules > 4.1", more],
    ["#d > more-rules", more],
  ] as const) {
    assert.deepEqual(await addressOf(text, section), { address, error: undefined }, section);
  }
  const dir = tempDir();
  try {
    const name = write(dir, "a.md", text);
    const outcome = await call(runtime(), dir, {
      action: "read",
      path: name,
      sections: ["more-rules", "session-rules"],
    });
    assert.equal(outcome.isError, false, outcome.text);
    const first = outcome.text.indexOf(`${more} · lines`);
    const second = outcome.text.indexOf(`${rules} · lines`);
    assert.ok(first >= 0 && second > first, outcome.text);
  } finally {
    cleanupRoots();
  }
});

test("specs/markdown-tool.md#section-addresses: a bare id is compared exactly, and a bare slug names nothing", async () => {
  const text = ["# Plain Title", "", "## 4. Rules {#session-rules}", ""].join("\n");
  for (const section of ["missing-rules", "Session-Rules", "session", "plain-title"]) {
    const { error } = await addressOf(text, section);
    assert.ok((error ?? "").startsWith(`no section "${section}" in `), `${section}: ${error}`);
  }
});

test("specs/markdown-tool.md#section-addresses: a heading text matches before a bare id, which its # still names", async () => {
  for (const heading of ["intro", "2. Intro {#start}"]) {
    const text = ["# Overview {#intro}", "", "t", "", `# ${heading}`, "", "t", ""].join("\n");
    assert.deepEqual(await addressOf(text, "intro"), { address: heading, error: undefined });
    assert.deepEqual(await addressOf(text, "#intro"), {
      address: "Overview {#intro}",
      error: undefined,
    });
  }
});

test("specs/markdown-tool.md#section-addresses: an exact heading text under a bare id matches before a looser one", async () => {
  const text = ["# A {#alpha}", "", "## 1.1 Examples", "", "## 1.2 Examples", ""].join("\n");
  assert.deepEqual(await addressOf(text, "alpha > 1.2 Examples"), {
    address: "A {#alpha} > 1.2 Examples",
    error: undefined,
  });
});

test("specs/markdown-tool.md#section-addresses: a bare id held by two headings is ambiguous", async () => {
  const text = ["# A {#dup}", "", "t", "", "# B {#dup}", "", "t", ""].join("\n");
  assert.match((await addressOf(text, "dup")).error ?? "", /^section "dup" matches 2 sections in /);
});

test("specs/markdown-tool.md#section-addresses: an edit takes a bare id as section and at, exempt from the renumbering collision", async () => {
  const text = ["# D", "", "## 1. Examples {#first}", "", "## 2. Examples {#second}", ""].join(
    "\n",
  );
  const outcome = await edit(text, [
    { op: "move", section: "first", position: "after", at: "second" },
    { op: "rename", section: "first", heading: "Alpha" },
  ]);
  assert.equal(outcome.isError, false, outcome.text);
  assert.equal(
    outcome.file,
    ["# D", "", "## 1. Examples {#second}", "", "## 2. Alpha {#first}", ""].join("\n"),
  );
});

test("specs/markdown-tool.md#section-addresses: a bare id as ancestor keeps the renumbering collision", async () => {
  const text = [
    "# 3. A {#alpha}",
    "",
    "## 3.1 Examples",
    "",
    "old",
    "",
    "# 4. B {#beta}",
    "",
    "## 4.1 Examples",
    "",
    "moved",
    "",
  ].join("\n");
  const move = { op: "move", section: "4.1", position: "first", at: "alpha" };
  for (const section of ["alpha > 3.1 Examples", "alpha > 3.1"]) {
    const outcome = await edit(text, [move, { op: "delete", section }]);
    assert.equal(outcome.isError, true, section);
    assert.match(outcome.text, /now names .*3\.1 Examples, renumbered by operation 0/);
    assert.equal(outcome.file, text);
  }
});
