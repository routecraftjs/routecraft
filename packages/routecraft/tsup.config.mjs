import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/internal.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  outDir: "dist",
  sourcemap: true,
  // Maps point at the published sources' line numbers without carrying
  // the sources, which were most of the tarball.
  esbuildOptions(options) {
    options.sourcesContent = false;
  },
  splitting: false,
  treeshake: true,
  target: "node22",
  platform: "node",
  // Optional peer deps must be marked external so they stay as runtime
  // imports (loaded lazily by the adapter) rather than getting inlined.
  // `bun:sqlite` is a Bun built-in, marked external so esbuild leaves it
  // untouched (the dynamic import resolves at runtime under Bun only).
  external: ["cheerio", "croner", "bun:sqlite"],
});
