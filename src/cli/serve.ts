import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { Effect, Layer, Result } from "effect";
import { FetchHttpClient, HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { HttpApiSwagger } from "effect/http-api";
import { type HttpApiOptions, makeHttpApi, type ReflectedRoute } from "../http-api/index.js";
import type { Contract } from "../model/index.js";

export interface ServeOptions {
  readonly host?: string;
  readonly port?: number;
  readonly prefix?: string;
  readonly endpoint?: string;
  readonly service?: string;
  readonly portName?: string;
  readonly operations?: readonly string[];
  readonly skipUnsupported?: boolean;
  readonly log?: (line: string) => void;
}

export interface ServeHandle {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly docsUrl: string;
  readonly openApiUrl: string;
  readonly routes: readonly ReflectedRoute[];
  readonly server: Server;
  readonly close: () => Promise<void>;
}

async function handleNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (request: Request) => Promise<Response>,
  fallbackOrigin: string,
): Promise<void> {
  const method = req.method ?? "GET";
  const hostHeader = req.headers.host;
  const origin = hostHeader ? `http://${hostHeader}` : fallbackOrigin;
  const rawUrl = req.url ?? "/";
  const requestUrl = `${origin}${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i];
    const value = req.rawHeaders[i + 1];
    if (key !== undefined && value !== undefined) headers.append(key, value);
  }
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers,
    signal: controller.signal,
  };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req) as unknown as BodyInit;
    init.duplex = "half";
  }
  const response = await handler(new Request(requestUrl, init));
  if (res.destroyed) return;
  res.statusCode = response.status;
  for (const [key, value] of response.headers) {
    if (key.toLowerCase() !== "set-cookie") res.setHeader(key, value);
  }
  const cookies = response.headers.getSetCookie?.() ?? [];
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  if (!response.body || method === "HEAD") {
    res.end();
    return;
  }
  for await (const chunk of response.body) {
    if (res.destroyed) break;
    if (!res.write(chunk)) await once(res, "drain");
  }
  if (!res.writableEnded) res.end();
}

export async function startServe(
  contract: Contract,
  options: ServeOptions = {},
): Promise<ServeHandle> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 3000;
  const log = options.log ?? console.log;

  const apiOptions: HttpApiOptions = {
    ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
    ...(options.service !== undefined ? { service: options.service } : {}),
    ...(options.portName !== undefined ? { port: options.portName } : {}),
    ...(options.operations !== undefined ? { operations: options.operations } : {}),
    ...(options.skipUnsupported ? { skipUnsupported: true } : {}),
    ...(options.endpoint !== undefined ? { client: { endpoint: options.endpoint } } : {}),
  };

  const reflected = await Effect.runPromise(makeHttpApi(contract, apiOptions).pipe(Effect.result));
  if (Result.isFailure(reflected)) throw reflected.failure;
  const bridge = reflected.success;

  const routesLayer = Layer.mergeAll(
    bridge.layer,
    HttpApiSwagger.layer(bridge.api),
    HttpRouter.add(
      "GET",
      "/openapi.json",
      Effect.succeed(HttpServerResponse.jsonUnsafe(bridge.openApi)),
    ),
  );

  const web = HttpRouter.toWebHandler(
    routesLayer.pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(HttpServer.layerServices)),
  );

  let baseUrl = `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${requestedPort}`;
  const server = createServer((req, res) => {
    void handleNodeRequest(req, res, web.handler, baseUrl).catch(() => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end("Internal Server Error");
      } else {
        res.destroy();
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, host);
    });
  } catch (err) {
    await web.dispose();
    throw err;
  }

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    await web.dispose();
    throw new Error("HTTP server did not bind to a TCP address");
  }
  const boundPort = address.port;
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  baseUrl = `http://${urlHost}:${boundPort}`;
  const docsUrl = `${baseUrl}/docs`;
  const openApiUrl = `${baseUrl}/openapi.json`;

  log(`Listening on ${baseUrl}`);
  log(`Swagger UI:  ${docsUrl}`);
  log(`OpenAPI:     ${openApiUrl}`);
  log("Routes:");
  for (const route of bridge.routes) log(`  ${route.method} ${baseUrl}${route.path}`);

  let closing: Promise<void> | undefined;
  const close = () => {
    if (!closing) {
      closing = (async () => {
        server.closeIdleConnections?.();
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
          server.closeAllConnections?.();
        });
        await web.dispose();
      })();
    }
    return closing;
  };

  return {
    host,
    port: boundPort,
    url: baseUrl,
    docsUrl,
    openApiUrl,
    routes: bridge.routes,
    server,
    close,
  };
}

export async function serveCommand(
  contract: Contract,
  options: ServeOptions = {},
): Promise<number> {
  const handle = await startServe(contract, options);
  return await new Promise<number>((resolve, reject) => {
    const shutdown = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void handle.close().then(
        () => resolve(0),
        (err) => reject(err),
      );
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
