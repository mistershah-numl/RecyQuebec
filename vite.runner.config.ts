// Builds the dedicated batch runner (scripts/batch-runner.ts) into ONE file,
// osint-worker/batch-runner.mjs, that needs only Node.js 20+ to run (no
// node_modules on the server / supercomputer). Not used by the web app build.
//
// envDir points at a folder without .env files, so no value from your .env is
// ever copied into the built file: the runner reads its settings at run time.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  envDir: fileURLToPath(new URL("./scripts", import.meta.url)),
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  ssr: {
    noExternal: true,
    target: "node",
  },
  build: {
    ssr: "scripts/batch-runner.ts",
    outDir: "osint-worker",
    // The output folder holds the Python worker: never empty it.
    emptyOutDir: false,
    copyPublicDir: false,
    target: "node20",
    minify: false,
    sourcemap: false,
    rollupOptions: {
      output: {
        format: "es",
        entryFileNames: "batch-runner.mjs",
        codeSplitting: false,
      },
    },
  },
});
