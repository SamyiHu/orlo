import { statSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FILE_CANDIDATES = [
  (base) => `${base}.ts`,
  (base) => `${base}.tsx`,
  (base) => path.join(base, "index.ts"),
  (base) => path.join(base, "index.tsx"),
];

const DIR_CANDIDATES = [
  (base) => path.join(base, "index.ts"),
  (base) => path.join(base, "index.tsx"),
];

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : undefined;
      if (
        (code !== "ERR_MODULE_NOT_FOUND" && code !== "ERR_UNSUPPORTED_DIR_IMPORT") ||
        !context.parentURL?.startsWith("file:")
      ) {
        throw err;
      }

      const queryIdx = specifier.search(/[?#]/);
      const rawPath = queryIdx === -1 ? specifier : specifier.slice(0, queryIdx);
      const suffix = queryIdx === -1 ? "" : specifier.slice(queryIdx);

      if (
        !rawPath.startsWith("./") &&
        !rawPath.startsWith("../") &&
        rawPath !== "." &&
        rawPath !== ".."
      ) {
        throw err;
      }

      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const basePath = path.resolve(parentDir, rawPath);
      const candidates = rawPath.endsWith("/") ? DIR_CANDIDATES : FILE_CANDIDATES;

      for (const toCandidate of candidates) {
        const candidate = toCandidate(basePath);
        if (isFile(candidate)) {
          return nextResolve(`${pathToFileURL(candidate).href}${suffix}`, context);
        }
      }

      throw err;
    }
  },
});
