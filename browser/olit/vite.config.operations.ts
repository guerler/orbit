import { defineConfig } from "vite";

export default defineConfig({
  build: {
    ssr: "src/agent/operations/index.ts",
    outDir: "dist",
    emptyOutDir: false,
    target: "node22",
    rollupOptions: { output: { entryFileNames: "operations.mjs", inlineDynamicImports: true } },
  },
  ssr: { noExternal: true, external: ["@galaxyproject/galaxy-ops", "vega", "vega-lite"] },
});
