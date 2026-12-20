// SPDX-FileCopyrightText: 2026 Bebeberloga contributors
// SPDX-License-Identifier: Apache-2.0
import { resolve } from "node:path";
import { defineConfig } from "vite";

const root = resolve(import.meta.dirname, "src/page");

export default defineConfig({
  root,
  base: "./",
  worker: { format: "es" },
  build: {
    outDir: resolve(import.meta.dirname, "dist/page"),
    emptyOutDir: true,
    target: "chrome140",
    rollupOptions: { input: { peer: resolve(root, "peer.html") } },
  },
});
