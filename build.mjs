import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// The DSH loader imports the bundle as ESM. Everything the plugin needs at
// runtime is either Node built-in or its own source, so the output is a single
// self-contained file with no runtime dependency on dsh packages.
const commonArgs = [
  "./src/index.ts",
  "--bundle",
  "--platform=node",
  "--format=esm",
  "--target=node22",
  "--outdir=dist",
  "--minify=false",
  "--legal-comments=inline",
  "--log-level=info",
];

/**
 * Prefer the platform-native esbuild binary: invoking it directly with
 * inherited stdio also works where piped child-process spawns are restricted.
 */
function findNativeEsbuild() {
  const packageName = `@esbuild/${process.platform}-${process.arch}`;
  try {
    const base = path.dirname(require.resolve(`${packageName}/package.json`));
    const candidates =
      process.platform === "win32"
        ? [path.join(base, "esbuild.exe")]
        : [path.join(base, "bin", "esbuild")];
    return candidates.find((candidate) => fs.existsSync(candidate));
  } catch {
    return undefined;
  }
}

await fs.promises.mkdir(path.join(root, "dist"), { recursive: true });
const native = findNativeEsbuild();
if (native) {
  const result = spawnSync(native, commonArgs, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
} else {
  const { build } = await import("esbuild");
  await build({
    absWorkingDir: root,
    entryPoints: { index: path.join(root, "src", "index.ts") },
    outdir: path.join(root, "dist"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: false,
    minify: false,
    legalComments: "inline",
    logLevel: "info",
  });
}

