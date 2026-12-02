import { Cause, Effect, Exit, Layer, Option, Schema, Stream } from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { type Contract, expanded, type Operation, type SoapHeader } from "../model/index.js";
import { type RuntimeOperation, reflectOperations } from "../runtime/client.js";
import { decodeElement, encodeElement, type Types } from "../runtime/codec.js";
import type { RawSoapHeader, SoapHeaderEntry, SoapHeadersRecord } from "../runtime/invoke.js";
import type { Selection } from "../selection.js";
import { attr, ENV, ENV12, escapeXml, parseXml, type XmlNode } from "../xml.js";
import { ServerConstructionError, SoapServerFault } from "./errors.js";

export { ServerConstructionError, SoapServerFault } from "./errors.js";

const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_XML_DEPTH = 128;

export interface SoapHandlerContext {
  readonly operation: string;
  readonly soapVersion: "1.1" | "1.2";
  readonly action: string;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly rawHeaders: readonly XmlNode[];
  readonly httpHeaders: Headers;
  readonly request: Request;
}

export type SoapResponseHeaders = SoapHeadersRecord | readonly SoapHeaderEntry[];

export interface SoapResponseEnvelope<T = unknown> {
  readonly _tag: "SoapResponseEnvelope";
  readonly output: T;
  readonly headers?: SoapResponseHeaders;
}

export function soapResponse<T>(
  output: T,
  options?: { readonly headers?: SoapResponseHeaders },
): SoapResponseEnvelope<T> {
  return {
    _tag: "SoapResponseEnvelope",
    output,
    ...(options?.headers !== undefined ? { headers: options.headers } : {}),
  };
}

function isSoapResponseEnvelope(value: unknown): value is SoapResponseEnvelope {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { _tag?: unknown })._tag === "SoapResponseEnvelope" &&
    "output" in value
  );
}

export type SoapOperationHandler = {
  bivarianceHack(input: unknown, context: SoapHandlerContext): Effect.Effect<unknown, unknown>;
}["bivarianceHack"];

export type SoapHandlers = Readonly<Record<string, SoapOperationHandler>>;

export interface SoapServerOptions extends Selection {
  /** Maximum request body size in bytes. Defaults to 1 MiB (1_048_576). */
  readonly maxRequestBytes?: number;
  /** Maximum XML element nesting depth. Defaults to 128. */
  readonly maxXmlDepth?: number;
  /** Additional SOAP header expanded names (`{namespace}local`) understood by the server. */
  readonly understoodHeaders?: readonly string[];
}

export interface SoapServer {
  readonly service: string;
  readonly port: string;
  readonly soapVersion: "1.1" | "1.2";
  readonly operations: ReadonlyMap<string, RuntimeOperation>;
  readonly handleWebRequest: (request: Request) => Promise<Response>;
  readonly handleEffect: (request: Request) => Effect.Effect<Response>;
  readonly httpApp: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    HttpServerRequest.HttpServerRequest
  >;
  readonly toHttpClient: () => HttpClient.HttpClient;
  readonly toHttpClientLayer: () => Layer.Layer<HttpClient.HttpClient>;
}

function soapContentType(isSoap12: boolean): string {
  return isSoap12 ? "application/soap+xml; charset=utf-8" : "text/xml; charset=utf-8";
}

function normalizeFaultCode(
  code: string | undefined,
  isSoap12: boolean,
  fallback: "client" | "server",
): string {
  const defaultCode = isSoap12
    ? fallback === "client"
      ? "s:Sender"
      : "s:Receiver"
    : fallback === "client"
      ? "s:Client"
      : "s:Server";
  if (!code?.trim()) return defaultCode;
  const trimmed = code.trim();
  const bare = trimmed.includes(":") ? trimmed.slice(trimmed.indexOf(":") + 1) : trimmed;
  if (isSoap12) {
    if (bare === "Client" || bare === "Sender") return "s:Sender";
    if (bare === "Server" || bare === "Receiver") return "s:Receiver";
    if (bare === "MustUnderstand") return "s:MustUnderstand";
    if (bare === "VersionMismatch") return "s:VersionMismatch";
    if (bare === "DataEncodingUnknown") return "s:DataEncodingUnknown";
    return trimmed.includes(":") ? trimmed : `s:${trimmed}`;
  }
  if (bare === "Client" || bare === "Sender") return "s:Client";
  if (bare === "Server" || bare === "Receiver") return "s:Server";
  if (bare === "MustUnderstand") return "s:MustUnderstand";
  if (bare === "VersionMismatch") return "s:VersionMismatch";
  return trimmed;
}

function buildFaultResponse(
  isSoap12: boolean,
  options: {
    readonly code: string;
    readonly message: string;
    readonly subcode?: string;
    readonly role?: string;
    readonly node?: string;
    readonly detailXml?: string;
  },
  status = 500,
): Response {
  const envNs = isSoap12 ? ENV12 : ENV;
  const safeMessage = escapeXml(options.message);
  let faultXml: string;
  if (isSoap12) {
    const subcodeXml = options.subcode
      ? `<s:Subcode><s:Value>${escapeXml(options.subcode)}</s:Value></s:Subcode>`
      : "";
    const nodeXml = options.node ? `<s:Node>${escapeXml(options.node)}</s:Node>` : "";
    const roleXml = options.role ? `<s:Role>${escapeXml(options.role)}</s:Role>` : "";
    const detailXml = options.detailXml ? `<s:Detail>${options.detailXml}</s:Detail>` : "";
    faultXml =
      `<s:Fault>` +
      `<s:Code><s:Value>${escapeXml(options.code)}</s:Value>${subcodeXml}</s:Code>` +
      `<s:Reason><s:Text xml:lang="en">${safeMessage}</s:Text></s:Reason>` +
      `${nodeXml}${roleXml}${detailXml}` +
      `</s:Fault>`;
  } else {
    const actorXml = options.role ? `<faultactor>${escapeXml(options.role)}</faultactor>` : "";
    const detailXml = options.detailXml ? `<detail>${options.detailXml}</detail>` : "";
    faultXml =
      `<s:Fault>` +
      `<faultcode>${escapeXml(options.code)}</faultcode>` +
      `<faultstring>${safeMessage}</faultstring>` +
      `${actorXml}${detailXml}` +
      `</s:Fault>`;
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="${envNs}"><s:Body>${faultXml}</s:Body></s:Envelope>`;
  return new Response(xml, {
    status,
    headers: { "content-type": soapContentType(isSoap12) },
  });
}

function extractSoapAction(request: Request, isSoap12: boolean): string | undefined {
  if (isSoap12) {
    const contentType = request.headers.get("content-type");
    if (!contentType) return undefined;
    const match = /;\s*action\s*=\s*(?:"([^"]*)"|([^;\s]*))/i.exec(contentType);
    if (!match) return undefined;
    return match[1] ?? match[2] ?? "";
  }
  const raw = request.headers.get("soapaction");
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  const quoted = /^"(.*)"$/.exec(trimmed);
  return quoted ? quoted[1]! : trimmed;
}

function isRawSoapHeader(value: unknown): value is RawSoapHeader {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { _tag?: unknown })._tag === "RawSoapHeader" &&
    typeof (value as { xml?: unknown }).xml === "string"
  );
}

function findOutputHeader(operation: Operation, name: string): SoapHeader {
  const headers = operation.outputHeaders ?? [];
  const byName = headers.find((h) => h.name === name);
  if (byName) return byName;
  const byLocal = headers.filter((h) => h.element.local === name);
  if (byLocal.length === 1) return byLocal[0]!;
  throw new Error(`Unknown SOAP output header: ${name}`);
}

function serializeResponseHeaders(
  headers: SoapResponseHeaders | undefined,
  operation: Operation,
  types: Types,
  isSoap12: boolean,
): string {
  if (!headers) return "";
  const entries: SoapHeaderEntry[] = Array.isArray(headers)
    ? [...headers]
    : Object.entries(headers)
        .filter(([, v]) => v !== undefined)
        .map(([name, value]) => ({ _tag: "TypedSoapHeader" as const, name, value }));
  if (!entries.length) return "";
  const parts: string[] = [];
  for (const entry of entries) {
    if (isRawSoapHeader(entry)) {
      if (/^\s*<\?xml\b/i.test(entry.xml))
        throw new Error("Raw SOAP header must not contain an XML declaration");
      parseXml(entry.xml);
      parts.push(entry.xml);
    } else {
      const def = findOutputHeader(operation, entry.name);
      let encoded = encodeElement(def.element, entry.value, types);
      const mustUnderstand = entry.mustUnderstand ?? def.mustUnderstand;
      if (mustUnderstand) {
        const muValue = isSoap12 ? "true" : "1";
        encoded = encoded.replace(/(\/?>)/, ` s:mustUnderstand="${muValue}"$1`);
      }
      parts.push(encoded);
    }
  }
  return `<s:Header>${parts.join("")}</s:Header>`;
}

async function readBodyLimited(
  request: Request,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false }> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    if (Number(contentLength.trim()) > maxBytes) {
      return { ok: false };
    }
  }
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

/** Builds a portable SOAP 1.1 / 1.2 server from a loaded WSDL contract and Effect handlers. */
export function makeSoapServer(
  contract: Contract,
  handlers: SoapHandlers,
  options: SoapServerOptions = {},
): Effect.Effect<SoapServer, ServerConstructionError> {
  return Effect.try({
    try: () => {
      const { port, operations } = reflectOperations(contract, options);
      const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
      const maxXmlDepth = options.maxXmlDepth ?? DEFAULT_MAX_XML_DEPTH;
      if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1) {
        throw new Error("maxRequestBytes must be a positive safe integer");
      }
      if (!Number.isSafeInteger(maxXmlDepth) || maxXmlDepth < 1) {
        throw new Error("maxXmlDepth must be a positive safe integer");
      }

      const handlerMap = new Map<string, SoapOperationHandler>();
      for (const [name, fn] of Object.entries(handlers)) {
        if (!operations.has(name)) {
          throw new Error(`Unknown SOAP operation handler: ${name}`);
        }
        if (typeof fn !== "function") {
          throw new Error(`Handler for operation ${name} must be a function`);
        }
        handlerMap.set(name, fn);
      }

      const soapVersion: "1.1" | "1.2" = port.soapVersion ?? "1.1";
      const isSoap12 = soapVersion === "1.2";
      const envNs = isSoap12 ? ENV12 : ENV;
      const understoodHeaders = new Set(options.understoodHeaders ?? []);

      const byInputElement = new Map<string, RuntimeOperation[]>();
      for (const op of operations.values()) {
        const key = expanded(op.definition.input);
        const list = byInputElement.get(key);
        if (list) list.push(op);
        else byInputElement.set(key, [op]);
      }

      const clientFault = (message: string) =>
        buildFaultResponse(isSoap12, {
          code: isSoap12 ? "s:Sender" : "s:Client",
          message,
        });

      const serverFault = (message = "Internal server error") =>
        buildFaultResponse(isSoap12, {
          code: isSoap12 ? "s:Receiver" : "s:Server",
          message,
        });

      const handleEffect = (request: Request): Effect.Effect<Response> =>
        Effect.gen(function* () {
          if (request.method.toUpperCase() !== "POST") {
            return new Response("Method Not Allowed", {
              status: 405,
              headers: { allow: "POST" },
            });
          }

          const bodyResult = yield* Effect.tryPromise({
            try: () => readBodyLimited(request, maxRequestBytes),
            catch: () => new Error("Failed to read request body"),
          }).pipe(Effect.catch(() => Effect.succeed({ ok: true as const, bytes: null })));

          if (!bodyResult.ok) {
            return new Response("Payload Too Large", { status: 413 });
          }
          if (bodyResult.bytes === null) {
            return clientFault("Failed to read request body");
          }

          let rawText: string;
          try {
            rawText = new TextDecoder("utf-8", { fatal: true }).decode(bodyResult.bytes);
          } catch {
            return clientFault("Invalid UTF-8 request body");
          }

          let root: XmlNode;
          try {
            root = parseXml(rawText, "<request>", maxXmlDepth);
          } catch {
            return clientFault("Malformed XML");
          }

          if (root.local !== "Envelope") {
            return clientFault(`Expected SOAP ${soapVersion} Envelope`);
          }
          if (root.namespace !== envNs) {
            if (root.namespace === ENV || root.namespace === ENV12) {
              return buildFaultResponse(isSoap12, {
                code: "s:VersionMismatch",
                message: `Expected SOAP ${soapVersion} Envelope`,
              });
            }
            return clientFault(`Expected SOAP ${soapVersion} Envelope`);
          }

          const nodes = root.children;
          const body = nodes.at(-1);
          if (
            root.text.trim() ||
            !body ||
            body.namespace !== envNs ||
            body.local !== "Body" ||
            nodes.length > 2 ||
            (nodes.length === 2 &&
              (nodes[0]?.namespace !== envNs || nodes[0]?.local !== "Header")) ||
            body.text.trim() ||
            body.children.length !== 1
          ) {
            return clientFault("Invalid SOAP envelope/body shape");
          }

          const payload = body.children[0]!;
          const candidates = byInputElement.get(expanded(payload));
          if (!candidates || candidates.length === 0) {
            return clientFault(`Unknown SOAP operation: ${expanded(payload)}`);
          }

          const actionHeader = extractSoapAction(request, isSoap12);
          let op: RuntimeOperation | undefined;
          if (candidates.length === 1) {
            op = candidates[0]!;
            if (
              actionHeader !== undefined &&
              actionHeader !== "" &&
              actionHeader !== op.definition.action
            ) {
              return clientFault("SOAPAction mismatch");
            }
          } else {
            if (actionHeader === undefined) {
              return clientFault("Ambiguous SOAP operation; SOAPAction required");
            }
            const matched = candidates.filter((c) => c.definition.action === actionHeader);
            if (matched.length !== 1) {
              return clientFault("SOAPAction mismatch");
            }
            op = matched[0]!;
          }

          const rawHeaderNodes = nodes.length === 2 ? nodes[0]!.children : [];
          const decodedHeaders: Record<string, unknown> = {};
          for (const header of rawHeaderNodes) {
            const mandatory = attr(header, "mustUnderstand", envNs);
            let isMandatory = false;
            if (mandatory !== undefined) {
              if (isSoap12) {
                if (mandatory === "1" || mandatory === "true") isMandatory = true;
                else if (mandatory !== "0" && mandatory !== "false") {
                  return clientFault("Invalid mustUnderstand attribute");
                }
              } else {
                if (mandatory === "1") isMandatory = true;
                else if (mandatory !== "0") {
                  return clientFault("Invalid mustUnderstand attribute");
                }
              }
            }

            const headerKey = expanded(header);
            const declared = op.definition.inputHeaders?.find(
              (h) => expanded(h.element) === headerKey,
            );
            const isRecognized = declared !== undefined || understoodHeaders.has(headerKey);
            if (isMandatory && !isRecognized) {
              return buildFaultResponse(isSoap12, {
                code: "s:MustUnderstand",
                message: `Unsupported mandatory SOAP header: ${headerKey}`,
              });
            }
            if (declared) {
              const cleanedHeader: XmlNode = {
                ...header,
                attributes: header.attributes.filter(
                  (a) =>
                    !(
                      a.namespace === envNs &&
                      ["mustUnderstand", "actor", "role", "relay"].includes(a.local)
                    ),
                ),
              };
              try {
                decodedHeaders[declared.name] = decodeElement(
                  declared.element,
                  cleanedHeader,
                  contract.types,
                );
              } catch {
                return clientFault(`Invalid SOAP header: ${declared.name}`);
              }
            }
          }

          let decodedInput: unknown;
          try {
            decodedInput = Schema.decodeUnknownSync(op.inputSchema)(
              decodeElement(op.definition.input, payload, contract.types),
            );
          } catch {
            return clientFault(`Invalid input for operation ${op.definition.name}`);
          }

          const handler = handlerMap.get(op.definition.name);
          if (!handler) {
            return serverFault(`Operation ${op.definition.name} is not implemented`);
          }

          const context: SoapHandlerContext = {
            operation: op.definition.name,
            soapVersion,
            action: op.definition.action,
            headers: decodedHeaders,
            rawHeaders: rawHeaderNodes,
            httpHeaders: request.headers,
            request,
          };

          const exit = yield* Effect.exit(Effect.suspend(() => handler(decodedInput, context)));

          if (Exit.isFailure(exit)) {
            const errorOpt = Cause.findErrorOption(exit.cause);
            if (Option.isSome(errorOpt) && errorOpt.value instanceof SoapServerFault) {
              const soapFault = errorOpt.value;
              let detailXml: string | undefined;
              if (soapFault.fault !== undefined) {
                const declaredFault = op.definition.faults.find((f) => f.name === soapFault.fault);
                if (!declaredFault) {
                  return serverFault();
                }
                try {
                  detailXml = encodeElement(
                    declaredFault.element,
                    soapFault.detail,
                    contract.types,
                  );
                } catch {
                  return serverFault();
                }
              }
              return buildFaultResponse(isSoap12, {
                code: normalizeFaultCode(
                  soapFault.code,
                  isSoap12,
                  soapFault.fault !== undefined ? "client" : "server",
                ),
                message: soapFault.message ?? soapFault.fault ?? "SOAP Fault",
                ...(soapFault.subcode !== undefined ? { subcode: soapFault.subcode } : {}),
                ...(soapFault.role !== undefined ? { role: soapFault.role } : {}),
                ...(soapFault.node !== undefined ? { node: soapFault.node } : {}),
                ...(detailXml !== undefined ? { detailXml } : {}),
              });
            }
            return serverFault();
          }

          const isOneWay = op.definition.oneWay === true || !op.definition.output;
          if (isOneWay) {
            return new Response(null, { status: 202 });
          }

          try {
            const rawResult = exit.value;
            const outputValue = isSoapResponseEnvelope(rawResult) ? rawResult.output : rawResult;
            const responseHeaders = isSoapResponseEnvelope(rawResult)
              ? rawResult.headers
              : undefined;
            const headerXml = serializeResponseHeaders(
              responseHeaders,
              op.definition,
              contract.types,
              isSoap12,
            );
            const encodedOutput = encodeElement(op.definition.output!, outputValue, contract.types);
            const xml = `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="${envNs}">${headerXml}<s:Body>${encodedOutput}</s:Body></s:Envelope>`;
            return new Response(xml, {
              status: 200,
              headers: { "content-type": soapContentType(isSoap12) },
            });
          } catch {
            return serverFault();
          }
        });

      const handleWebRequest = (request: Request): Promise<Response> =>
        Effect.runPromise(handleEffect(request));

      const httpApp: SoapServer["httpApp"] = Effect.flatMap(
        HttpServerRequest.HttpServerRequest,
        (req) =>
          HttpServerRequest.toWeb(req).pipe(
            Effect.flatMap(handleEffect),
            Effect.map(HttpServerResponse.fromWeb),
            Effect.catch(() =>
              Effect.succeed(HttpServerResponse.text("Bad Request", { status: 400 })),
            ),
          ),
      );

      const toHttpClient = (): HttpClient.HttpClient =>
        HttpClient.make((request, url, signal) =>
          Effect.gen(function* () {
            const headers = new Headers();
            for (const [key, value] of Object.entries(request.headers)) {
              headers.set(key, value);
            }
            let body: BodyInit | undefined;
            const reqBody = request.body;
            switch (reqBody._tag) {
              case "Empty":
                body = undefined;
                break;
              case "Uint8Array": {
                const copy = new Uint8Array(reqBody.body.byteLength);
                copy.set(reqBody.body);
                body = copy;
                if (reqBody.contentType && !headers.has("content-type")) {
                  headers.set("content-type", reqBody.contentType);
                }
                break;
              }
              case "FormData":
                body = reqBody.formData;
                break;
              case "Stream": {
                const chunks = yield* Stream.runCollect(reqBody.stream).pipe(
                  Effect.mapError(
                    (cause) =>
                      new HttpClientError.HttpClientError({
                        reason: new HttpClientError.TransportError({
                          request,
                          cause,
                        }),
                      }),
                  ),
                );
                let total = 0;
                for (const chunk of chunks) total += chunk.byteLength;
                const combined = new Uint8Array(total);
                let offset = 0;
                for (const chunk of chunks) {
                  combined.set(chunk, offset);
                  offset += chunk.byteLength;
                }
                body = combined;
                if (reqBody.contentType && !headers.has("content-type")) {
                  headers.set("content-type", reqBody.contentType);
                }
                break;
              }
              case "Raw":
                body = reqBody.body as BodyInit;
                if (reqBody.contentType && !headers.has("content-type")) {
                  headers.set("content-type", reqBody.contentType);
                }
                break;
            }
            const webRequest = new Request(url.toString(), {
              method: request.method,
              headers,
              ...(body !== undefined ? { body } : {}),
              signal,
            });
            const webResponse = yield* handleEffect(webRequest);
            return HttpClientResponse.fromWeb(request, webResponse);
          }),
        );

      const toHttpClientLayer = (): Layer.Layer<HttpClient.HttpClient> =>
        Layer.succeed(HttpClient.HttpClient, toHttpClient());

      return {
        service: port.service,
        port: port.name,
        soapVersion,
        operations: new Map(operations),
        handleWebRequest,
        handleEffect,
        httpApp,
        toHttpClient,
        toHttpClientLayer,
      };
    },
    catch: (e) =>
      new ServerConstructionError({
        message: e instanceof Error ? e.message : "Cannot construct SOAP server",
      }),
  });
}
