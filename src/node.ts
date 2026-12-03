import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Effect, Layer } from "effect";
import { ResourceError } from "./errors.js";
import { ResourceLoader } from "./loader.js";
import { type NetworkPolicy, readRemote } from "./network.js";

export type { NetworkPolicy } from "./network.js";

export const sourceUrl = (source: string): string =>
  /^[a-z][a-z\d+.-]*:/i.test(source) ? new URL(source).href : pathToFileURL(resolve(source)).href;

export const sourceRoot = (source: string): string => dirname(fileURLToPath(sourceUrl(source)));

/** Local roots plus explicit, connection-pinned remote access. No remote access by default. */
export const nodeLoader = (roots: readonly string[], network: NetworkPolicy = {}) =>
  Layer.succeed(ResourceLoader, {
    read: (url, maxBytes) =>
      Effect.tryPromise({
        try: async (signal) => {
          if (new URL(url).protocol !== "file:")
            return readRemote(new URL(url), maxBytes, network, signal);
          const target = await realpath(fileURLToPath(url));
          const allowed = await Promise.all(roots.map((root) => realpath(root)));
          if (
            !allowed.some((root) => {
              const rel = relative(root, target);
              return (
                rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
              );
            })
          )
            throw new Error("Source is outside configured roots");
          const handle = await open(target, "r");
          try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size > maxBytes)
              throw new Error("Source is not a regular file or exceeds byte limit");
            const chunks: Buffer[] = [];
            let size = 0;
            while (true) {
              signal.throwIfAborted();
              const buffer = Buffer.alloc(Math.min(65536, maxBytes - size + 1));
              const { bytesRead } = await handle.read(buffer);
              if (!bytesRead) break;
              size += bytesRead;
              if (size > maxBytes) throw new Error("Document byte limit exceeded");
              chunks.push(buffer.subarray(0, bytesRead));
            }
            return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
          } finally {
            await handle.close();
          }
        },
        catch: (e) =>
          new ResourceError({
            message: e instanceof Error && !("code" in e) ? e.message : "Cannot read source",
          }),
      }),
  });
