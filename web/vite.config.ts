import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "fs";
import path from "path";

const realRoot = fs.realpathSync(__dirname);

export default defineConfig({
  root: realRoot,
  plugins: [react()],
  base: "/",
  build: {
    outDir: path.resolve(realRoot, "../desktop-tauri/dist"),
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 1600,
    rollupOptions: {
      onwarn(warning, warn) {
        const src = warning.id || warning.loc?.file || "";
        if (warning.code === "INVALID_ANNOTATION" && src.includes("node_modules")) {
          return;
        }
        warn(warning);
      },
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("@xyflow/react") || id.includes("@xyflow/system")) {
            return "vendor-xyflow";
          }
          if (id.includes("katex")) {
            return "vendor-math";
          }
          if (id.includes("@git-diff-view")) {
            return "vendor-diff";
          }
          if (id.includes("@xterm")) {
            return "vendor-xterm";
          }
          if (id.includes("highlight.js") || id.includes("lowlight")) {
            return "vendor-syntax";
          }
          if (id.includes("lucide-react")) {
            return "vendor-icons";
          }
          if (
            id.includes("react-dom") ||
            id.includes("react/") ||
            id.includes("scheduler") ||
            id.includes("zustand")
          ) {
            return "vendor-react";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8766",
        changeOrigin: true,
      },
    },
  },
});
