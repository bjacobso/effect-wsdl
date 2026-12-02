import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatDiagnostic } from "../src/cli/index.js";
import { startServe } from "../src/cli/serve.js";
import {
  load,
  memoryLoader,
  ResolutionError,
  ResourceError,
  UnsupportedFeatureError,
  version,
} from "../src/index.js";

const exec = promisify(execFile);
const cliEntry = resolve("dist/cli/index.js");
const ordersFixture = resolve("test/fixtures/orders.wsdl");
const ordersWsdl = await readFile(ordersFixture, "utf8");

const envelope = (body: string) =>
  `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>${body}</s:Body></s:Envelope>`;

function runCli(args: readonly string[], cwd?: string) {
  return exec(process.execPath, [cliEntry, ...args], {
    cwd: cwd ?? resolve("."),
    timeout: 15000,
  });
}

function waitForOutput(
  child: ChildProcess,
  stream: "stdout" | "stderr",
  predicate: (accumulated: string) => boolean,
  timeoutMs = 10000,
): Promise<string> {
  return new Promise((resolveOutput, rejectOutput) => {
    let buffer = "";
    const target = child[stream];
    if (!target) {
      rejectOutput(new Error(`Missing ${stream} stream`));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      rejectOutput(new Error(`Timed out waiting for ${stream}; received:\n${buffer}`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buffer += String(chunk);
      if (predicate(buffer)) {
        cleanup();
        resolveOutput(buffer);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      rejectOutput(
        new Error(
          `Process exited early (code=${code}, signal=${signal}) before matching ${stream}; received:\n${buffer}`,
        ),
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      target.off("data", onData);
      child.off("exit", onExit);
    };
    target.on("data", onData);
    child.once("exit", onExit);
  });
}

function waitForExit(child: ChildProcess, timeoutMs = 10000): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectExit(new Error("Timed out waiting for child process exit"));
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });
}

let upstreamServer: Server;
let upstreamEndpoint: string;

beforeAll(async () => {
  upstreamServer = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (body.includes("missing")) {
      res.writeHead(500);
      res.end(
        envelope(
          '<s:Fault><faultcode>s:Client</faultcode><faultstring>Order missing</faultstring><detail><OrderNotFound xmlns="urn:orders"><orderId>missing</orderId></OrderNotFound></detail></s:Fault>',
        ),
      );
      return;
    }
    res.end(
      envelope(
        '<GetOrderResponse xmlns="urn:orders"><orderId>42</orderId><status>shipped</status><total>99.50</total></GetOrderResponse>',
      ),
    );
  });
  await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
  const address = upstreamServer.address();
  if (!address || typeof address === "string") throw new Error("Missing upstream address");
  upstreamEndpoint = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  upstreamServer.closeAllConnections();
  await new Promise<void>((r) => upstreamServer.close(() => r()));
});

describe("CLI --help, --version, and exit codes", () => {
  it("prints version and help with exit code 0", async () => {
    const ver = await runCli(["--version"]);
    expect(ver.stdout.trim()).toBe(version);

    const help = await runCli(["--help"]);
    expect(help.stdout).toContain("effect-wsdl serve");
    expect(help.stdout).toContain("--watch");
    expect(help.stdout).toContain("--port-name");
    expect(help.stdout).toContain("--endpoint");
    expect(help.stdout).toContain("--operation");
  });

  it("returns exit code 2 for usage errors", async () => {
    const badInvocations = [
      [],
      ["unknown", ordersFixture],
      ["inspect"],
      ["inspect", ordersFixture, "--port-name", "OrdersPort"],
      ["generate", ordersFixture],
      ["generate", ordersFixture, "--out", "out", "--check", "--watch"],
      ["generate", ordersFixture, "--out", "out", "--json"],
      ["serve", ordersFixture, "--port", "abc"],
      ["serve", ordersFixture, "--port", "70000"],
      ["serve", ordersFixture, "--json"],
      ["--unknown-flag"],
    ];
    await Promise.all(
      badInvocations.map((args) => expect(runCli(args)).rejects.toMatchObject({ code: 2 })),
    );
  }, 15_000);

  it("returns exit codes 0, 1, and 3 for inspect and generate lifecycle", async () => {
    const temp = await mkdtemp(join(tmpdir(), "wsdl-cli-codes-"));
    const out = join(temp, "generated");
    try {
      const inspected = await runCli(["inspect", ordersFixture]);
      expect(inspected.stdout).toContain("{urn:orders}Orders / OrdersSoap: GetOrder");

      const inspectedJson = await runCli(["inspect", ordersFixture, "--json"]);
      expect(JSON.parse(inspectedJson.stdout).services[0].name).toBe("{urn:orders}Orders");

      await expect(
        runCli(["generate", ordersFixture, "--out", out, "--check"]),
      ).rejects.toMatchObject({ code: 3 });

      await runCli(["generate", ordersFixture, "--out", out]);
      await runCli(["generate", ordersFixture, "--out", out, "--check"]);

      await writeFile(join(out, "client.ts"), "// stale\n");
      await expect(
        runCli(["generate", ordersFixture, "--out", out, "--check"]),
      ).rejects.toMatchObject({ code: 3 });

      await expect(runCli(["inspect", join(temp, "missing.wsdl")])).rejects.toMatchObject({
        code: 1,
      });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("rich diagnostic formatting", () => {
  it("formats local file ResolutionError with path, line:column, source line, and caret", async () => {
    const temp = await mkdtemp(join(tmpdir(), "wsdl-diag-"));
    const filePath = join(temp, "broken.wsdl");
    try {
      await writeFile(
        filePath,
        [
          '<definitions xmlns="http://schemas.xmlsoap.org/wsdl/">',
          '  <types><xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">',
          '    <xs:element name="bad" type="tns:MissingType"/>',
          "  </xs:schema></types>",
          "</definitions>",
        ].join("\n"),
      );
      const err = new ResolutionError({
        message: "Unresolved type {urn:test}MissingType",
        location: { source: pathToFileURL(filePath).href, line: 3, column: 33 },
      });
      const formatted = await formatDiagnostic(err);
      expect(formatted).toContain("ResolutionError: Unresolved type {urn:test}MissingType");
      expect(formatted).toContain(`--> ${filePath}:3:33`);
      expect(formatted).toContain('3 |     <xs:element name="bad" type="tns:MissingType"/>');
      expect(formatted).toContain("  |                                 ^");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it("formats remote UnsupportedFeatureError and unlocated ResourceError cleanly", async () => {
    const remoteErr = new UnsupportedFeatureError({
      message: "SOAP 1.2 is not supported",
      location: { source: "https://example.com/service.wsdl", line: 10, column: 4 },
    });
    const remoteFormatted = await formatDiagnostic(remoteErr);
    expect(remoteFormatted).toBe(
      "UnsupportedFeatureError: SOAP 1.2 is not supported\n  --> https://example.com/service.wsdl:10:4",
    );

    const resourceErr = new ResourceError({ message: "Source not found" });
    expect(await formatDiagnostic(resourceErr)).toBe("ResourceError: Source not found");
  });

  it("prints rich diagnostics from CLI when loading or generating a broken local WSDL", async () => {
    const temp = await mkdtemp(join(tmpdir(), "wsdl-cli-diag-"));
    const noServiceWsdl = join(temp, "no-service.wsdl");
    const unsupportedWsdl = join(temp, "unsupported.wsdl");
    try {
      await writeFile(
        noServiceWsdl,
        ordersWsdl.replace(/<wsdl:service[\s\S]*<\/wsdl:service>/, ""),
      );
      let inspectErr = "";
      try {
        await runCli(["inspect", noServiceWsdl]);
        expect.unreachable("Expected inspect to fail");
      } catch (e) {
        const err = e as { code: number; stderr: string };
        expect(err.code).toBe(1);
        inspectErr = err.stderr;
      }
      expect(inspectErr).toContain("ResolutionError: No WSDL service ports found");
      expect(inspectErr).toContain(noServiceWsdl);
      expect(inspectErr).toContain("^");

      await writeFile(
        unsupportedWsdl,
        ordersWsdl.replace("<xs:complexType>", '<xs:complexType mixed="true">'),
      );
      let genErr = "";
      try {
        await runCli(["generate", unsupportedWsdl, "--out", join(temp, "out")]);
        expect.unreachable("Expected generate to fail");
      } catch (e) {
        const err = e as { code: number; stderr: string };
        expect(err.code).toBe(1);
        genErr = err.stderr;
      }
      expect(genErr).toContain("UnsupportedFeatureError: Mixed content is unsupported");
      expect(genErr).toContain(unsupportedWsdl);
      expect(genErr).toContain('mixed="true"');
      expect(genErr).toContain("^");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe("effect-wsdl serve", () => {
  it("serves reflected POST routes, /docs, and /openapi.json via startServe and closes cleanly", async () => {
    const contract = await Effect.runPromise(
      load("file:///orders.wsdl").pipe(
        Effect.provide(memoryLoader({ "file:///orders.wsdl": ordersWsdl })),
      ),
    );
    const logs: string[] = [];
    const handle = await startServe(contract, {
      host: "127.0.0.1",
      port: 0,
      prefix: "/api",
      endpoint: upstreamEndpoint,
      operations: ["GetOrder"],
      log: (line) => logs.push(line),
    });
    try {
      expect(logs.join("\n")).toContain(`Listening on ${handle.url}`);
      expect(logs.join("\n")).toContain(`Swagger UI:  ${handle.docsUrl}`);
      expect(logs.join("\n")).toContain(`POST ${handle.url}/api/GetOrder`);

      const okRes = await fetch(`${handle.url}/api/GetOrder`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "42" }),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ orderId: "42", status: "shipped", total: "99.50" });

      const faultRes = await fetch(`${handle.url}/api/GetOrder`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "missing" }),
      });
      expect(faultRes.status).toBe(502);
      expect(await faultRes.json()).toMatchObject({
        _tag: "WsdlSoapFault",
        operation: "GetOrder",
        detail: { _tag: "OrderNotFound", value: { orderId: "missing" } },
      });

      const badRes = await fetch(`${handle.url}/api/GetOrder`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: 123 }),
      });
      expect(badRes.status).toBe(400);

      const docsRes = await fetch(handle.docsUrl);
      expect(docsRes.status).toBe(200);
      expect(docsRes.headers.get("content-type")).toContain("text/html");
      expect(await docsRes.text()).toContain("swagger");

      const openApiRes = await fetch(handle.openApiUrl);
      expect(openApiRes.status).toBe(200);
      const spec = (await openApiRes.json()) as { paths: Record<string, unknown> };
      expect(spec.paths["/api/GetOrder"]).toBeDefined();
    } finally {
      await handle.close();
      await handle.close();
    }
    await expect(fetch(handle.openApiUrl)).rejects.toThrow();
  });

  it("runs `effect-wsdl serve` as a CLI subprocess and shuts down cleanly on SIGTERM", async () => {
    const child = spawn(
      process.execPath,
      [
        cliEntry,
        "serve",
        ordersFixture,
        "--port",
        "0",
        "--host",
        "127.0.0.1",
        "--prefix",
        "/soap",
        "--endpoint",
        upstreamEndpoint,
        "--service",
        "{urn:orders}Orders",
        "--port-name",
        "OrdersSoap",
        "--operation",
        "GetOrder",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      const startup = await waitForOutput(child, "stdout", (text) =>
        text.includes("/soap/GetOrder"),
      );
      const match = /Listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(startup);
      expect(match?.[1]).toBeDefined();
      const baseUrl = match![1]!;
      expect(startup).toContain(`Swagger UI:  ${baseUrl}/docs`);
      expect(startup).toContain(`OpenAPI:     ${baseUrl}/openapi.json`);

      const postRes = await fetch(`${baseUrl}/soap/GetOrder`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "42" }),
      });
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({ orderId: "42", status: "shipped", total: "99.50" });

      const docsRes = await fetch(`${baseUrl}/docs`);
      expect(docsRes.status).toBe(200);

      const openApiRes = await fetch(`${baseUrl}/openapi.json`);
      expect(openApiRes.status).toBe(200);
      const spec = (await openApiRes.json()) as { paths: Record<string, unknown> };
      expect(spec.paths["/soap/GetOrder"]).toBeDefined();

      child.kill("SIGTERM");
      expect(await waitForExit(child)).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
});

describe("effect-wsdl generate --watch", () => {
  it("regenerates on .wsdl changes, survives transient errors, and exits cleanly on SIGTERM", async () => {
    const temp = await mkdtemp(join(tmpdir(), "wsdl-watch-"));
    const wsdlPath = join(temp, "orders.wsdl");
    const outDir = join(temp, "generated");
    await writeFile(wsdlPath, ordersWsdl);

    const child = spawn(
      process.execPath,
      [cliEntry, "generate", wsdlPath, "--out", outDir, "--watch"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await waitForOutput(child, "stderr", (text) => text.includes("Watching "));
      const initialClient = await readFile(join(outDir, "client.ts"), "utf8");
      expect(initialClient).toContain("getOrder");

      // Introduce a transient contract error and verify watcher prints diagnostic without crashing
      const errorPromise = waitForOutput(child, "stderr", (text) =>
        text.includes("UnsupportedFeatureError:"),
      );
      await writeFile(
        wsdlPath,
        ordersWsdl.replace("<xs:complexType>", '<xs:complexType mixed="true">'),
      );
      const errOut = await errorPromise;
      expect(errOut).toContain("^");
      expect(child.exitCode).toBeNull();

      // Fix the WSDL with a renamed operation and verify regeneration succeeds
      const regenPromise = waitForOutput(child, "stderr", (text) =>
        text.includes(`Generated client in ${outDir}`),
      );
      await writeFile(wsdlPath, ordersWsdl.replaceAll("GetOrder", "FetchOrder"));
      await regenPromise;
      const updatedClient = await readFile(join(outDir, "client.ts"), "utf8");
      expect(updatedClient).toContain("fetchOrder");

      child.kill("SIGTERM");
      expect(await waitForExit(child)).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await rm(temp, { recursive: true, force: true });
    }
  }, 15000);
});
