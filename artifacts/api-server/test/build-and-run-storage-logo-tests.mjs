import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const artifactDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.resolve(artifactDir, ".storage-logo-test-dist");
const outputFile = path.join(outputDir, "storage-logo.test.mjs");

try {
  await build({
    entryPoints: [path.join(artifactDir, "test", "storage-logo.test.ts")],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: outputFile,
    plugins: [{
      name: "synthetic-object-storage",
      setup(builder) {
        builder.onResolve({ filter: /objectStorage$/ }, () => ({
          path: "synthetic-object-storage",
          namespace: "storage-logo-test",
        }));
        builder.onLoad({ filter: /.*/, namespace: "storage-logo-test" }, () => ({
          contents: `
            export const mockStorage = {
              metadata: { contentType: "image/svg+xml", size: 0, metadata: {} },
              bytes: Buffer.alloc(0),
              lookupError: null,
              downloadError: null,
              calls: [],
            };
            export const objectStorageClient = {
              bucket(bucketId) {
                return {
                  file(objectName) {
                    return {
                      async getMetadata() {
                        mockStorage.calls.push({ bucketId, objectName, downloaded: false });
                        if (mockStorage.lookupError) throw mockStorage.lookupError;
                        return [mockStorage.metadata];
                      },
                      async download() {
                        if (mockStorage.downloadError) throw mockStorage.downloadError;
                        const call = mockStorage.calls.findLast(item =>
                          item.bucketId === bucketId && item.objectName === objectName
                        );
                        if (call) call.downloaded = true;
                        return [Buffer.from(mockStorage.bytes)];
                      },
                    };
                  },
                };
              },
            };
          `,
          resolveDir: artifactDir,
        }));
      },
    }],
    logLevel: "info",
  });
  const result = spawnSync(process.execPath, ["--test", outputFile], {
    cwd: artifactDir,
    env: process.env,
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(outputDir, { recursive: true, force: true });
}
