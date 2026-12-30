import test from "node:test";
import assert from "node:assert/strict";
import {
  parseInlineFileCodeCandidate,
  resolveAbsoluteAndRelativePaths,
} from "../src/utils/fileRefPaths.ts";

test("resolveAbsoluteAndRelativePaths resolves Windows case-insensitive workspace paths and anchors", () => {
  const cwd = "C:\\Users\\hu\\Desktop\\WorkSpace\\Workflow";

  // 1. file:/// URI with lowercase drive & #L anchor inside workspace
  const r1 = resolveAbsoluteAndRelativePaths(
    "file:///c:/Users/hu/Desktop/WorkSpace/Workflow/web/src/App.tsx#L10-L20",
    cwd
  );
  assert.equal(r1.absolutePath, "c:\\Users\\hu\\Desktop\\WorkSpace\\Workflow\\web\\src\\App.tsx");
  assert.equal(r1.relativePath, "web/src/App.tsx");
  assert.equal(r1.basename, "App.tsx");
  assert.equal(r1.ext, "tsx");
  assert.equal(r1.isInsideWorkspace, true);

  // 2. Root workspace file
  const r2 = resolveAbsoluteAndRelativePaths("03.json", cwd);
  assert.equal(r2.absolutePath, "C:\\Users\\hu\\Desktop\\WorkSpace\\Workflow\\03.json");
  assert.equal(r2.relativePath, "03.json");
  assert.equal(r2.basename, "03.json");
  assert.equal(r2.isInsideWorkspace, true);

  // 3. Relative path with ./ and .. segments
  const r3 = resolveAbsoluteAndRelativePaths("./web/src/../tests/fileRefPaths.test.ts", cwd);
  assert.equal(r3.relativePath, "web/tests/fileRefPaths.test.ts");
  assert.equal(r3.isInsideWorkspace, true);

  // 4. External path outside workspace falls back cleanly to absolute path
  const r4 = resolveAbsoluteAndRelativePaths("D:\\External\\report.md", cwd);
  assert.equal(r4.absolutePath, "D:\\External\\report.md");
  assert.equal(r4.relativePath, "D:\\External\\report.md");
  assert.equal(r4.isInsideWorkspace, false);
});

test("parseInlineFileCodeCandidate promotes unambiguous file tokens and rejects code/flags/MIME", () => {
  // Positive matches
  assert.deepEqual(parseInlineFileCodeCandidate("03.md"), {
    path: "03.md",
    label: "03.md",
  });
  assert.deepEqual(parseInlineFileCodeCandidate("03.json"), {
    path: "03.json",
    label: "03.json",
  });
  assert.deepEqual(parseInlineFileCodeCandidate("03-optics-vial-slider.webp"), {
    path: "03-optics-vial-slider.webp",
    label: "03-optics-vial-slider.webp",
  });
  assert.deepEqual(parseInlineFileCodeCandidate("web/src/App.tsx#L10-L20"), {
    path: "web/src/App.tsx",
    label: "web/src/App.tsx",
    lineTag: "L10-L20",
  });
  assert.deepEqual(parseInlineFileCodeCandidate("crates/orlo-core/src/lib.rs:42"), {
    path: "crates/orlo-core/src/lib.rs",
    label: "crates/orlo-core/src/lib.rs",
    lineTag: "L42",
  });
  assert.deepEqual(parseInlineFileCodeCandidate("package.json"), {
    path: "package.json",
    label: "package.json",
  });
  assert.deepEqual(parseInlineFileCodeCandidate("vite.config.ts"), {
    path: "vite.config.ts",
    label: "vite.config.ts",
  });
  assert.deepEqual(parseInlineFileCodeCandidate("Cargo.toml"), {
    path: "Cargo.toml",
    label: "Cargo.toml",
  });

  // Negative rejections (must stay ordinary inline <code>)
  for (const nonFile of [
    "console.log",
    "res.json",
    "req.html",
    "window.open",
    "application/json",
    "image/webp",
    "formal-docs",
    "auditNoteImages",
    "pnpm release:check",
    "--port",
    "v2.0.20",
    "C:\\...\\web",
    "/api/fs/open",
    "$HOME/test.md",
  ]) {
    assert.equal(
      parseInlineFileCodeCandidate(nonFile),
      null,
      `expected "${nonFile}" not to be treated as a file pill`
    );
  }
});
