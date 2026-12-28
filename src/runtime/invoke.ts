import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Metric,
  Option,
  Redacted,
  Schema,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { expanded, type Operation, type SoapHeader } from "../model/index.js";
import { attr, ENV, ENV12, parseXml, qname, type XmlNode } from "../xml.js";
import { decodeElement, encodeElement, type Types } from "./codec.js";
import {
  HttpStatusError,
  InputValidationError,
  type OperationError,
  ResponseDecodeError,
  SoapFault,
  TimeoutError,
  TransportError,
} from "./errors.js";

export type HeaderValue = string | Redacted.Redacted<string>;
export type HeaderMap = Readonly<Record<string, HeaderValue>>;
export type HeadersInput = HeaderMap | Effect.Effect<HeaderMap>;

export interface RawSoapHeader {
  readonly _tag: "RawSoapHeader";
  readonly xml: string;
}

export interface TypedSoapHeader {
  readonly _tag: "TypedSoapHeader";
  readonly name: string;
  readonly value: unknown;
  readonly mustUnderstand?: boolean;
}

export type SoapHeaderEntry = RawSoapHeader | TypedSoapHeader;
export type SoapHeaderValue = SoapHeaderEntry | Effect.Effect<SoapHeaderEntry>;
export type SoapHeadersRecord = Readonly<Record<string, unknown>>;
export type SoapHeadersInput =
  | SoapHeadersRecord
  | SoapHeaderEntry
  | readonly SoapHeaderValue[]
  | Effect.Effect<SoapHeadersRecord | SoapHeaderEntry | readonly SoapHeaderEntry[]>;

export function rawSoapHeader(xml: string): RawSoapHeader {
  return { _tag: "RawSoapHeader", xml };
}

export function typedSoapHeader(
  name: string,
  value: unknown,
  options?: { readonly mustUnderstand?: boolean },
): TypedSoapHeader {
  return {
    _tag: "TypedSoapHeader",
    name,
    value,
    ...(options?.mustUnderstand !== undefined ? { mustUnderstand: options.mustUnderstand } : {}),
  };
}

export interface ClientConfig {
  readonly endpoint?: string;
  readonly timeout?: Duration.Input;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly headers?: HeadersInput;
  readonly soapHeaders?: SoapHeadersInput;
}

export interface InvokeOptions {
  readonly endpoint?: string;
  readonly timeout?: Duration.Input;
  readonly headers?: HeadersInput;
  readonly soapHeaders?: SoapHeadersInput;
}

export const soapRequestsTotal: Metric.Counter<number> = Metric.counter("soap_requests_total", {
  description: "Total SOAP operations invoked",
  incremental: true,
});

export const soapFaultsTotal: Metric.Counter<number> = Metric.counter("soap_faults_total", {
  description: "Total SOAP faults returned",
  incremental: true,
});

export const soapDurationMs: Metric.Histogram<number> = Metric.histogram("soap_duration_ms", {
  description: "SOAP operation duration in milliseconds",
  boundaries: Metric.exponentialBoundaries({ start: 5, factor: 2, count: 12 }),
});

const XML_NS = "http://www.w3.org/XML/1998/namespace";

const FORBIDDEN_HEADERS = new Set([
  "content-type",
  "soapaction",
  "content-length",
  "host",
  "transfer-encoding",
]);

function validateHeaders(headers: HeaderMap): void {
  if (Object.keys(headers).some((k) => FORBIDDEN_HEADERS.has(k.toLowerCase())))
    throw new Error("Cannot override protocol headers");
}

function unwrapHeaders(headers: HeaderMap): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    resolved[key] = Redacted.isRedacted(value) ? Redacted.value(value) : value;
  }
  return resolved;
}

function isRawSoapHeader(value: unknown): value is RawSoapHeader {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { _tag?: unknown })._tag === "RawSoapHeader" &&
    typeof (value as { xml?: unknown }).xml === "string"
  );
}

function isTypedSoapHeader(value: unknown): value is TypedSoapHeader {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { _tag?: unknown })._tag === "TypedSoapHeader" &&
    typeof (value as { name?: unknown }).name === "string"
  );
}

function normalizeSoapHeaderSource(
  value: SoapHeadersRecord | SoapHeaderEntry | readonly SoapHeaderEntry[],
): readonly SoapHeaderEntry[] {
  if (isRawSoapHeader(value) || isTypedSoapHeader(value)) return [value];
  if (Array.isArray(value)) return value;
  const entries: SoapHeaderEntry[] = [];
  for (const [name, headerValue] of Object.entries(value)) {
    if (headerValue !== undefined) {
      entries.push({ _tag: "TypedSoapHeader", name, value: headerValue });
    }
  }
  return entries;
}

function resolveSoapHeaders(
  input: SoapHeadersInput | undefined,
): Effect.Effect<readonly SoapHeaderEntry[]> {
  if (input === undefined) return Effect.succeed([]);
  if (Effect.isEffect(input)) {
    return Effect.map(input, normalizeSoapHeaderSource);
  }
  if (Array.isArray(input)) {
    return Effect.forEach(input as readonly SoapHeaderValue[], (item) =>
      Effect.isEffect(item) ? item : Effect.succeed(item),
    );
  }
  return Effect.succeed(normalizeSoapHeaderSource(input as SoapHeadersRecord | SoapHeaderEntry));
}

function mergeSoapHeaders(
  base: readonly SoapHeaderEntry[],
  override: readonly SoapHeaderEntry[],
): readonly SoapHeaderEntry[] {
  if (!override.length) return base;
  if (!base.length) return override;
  const overrideTypedNames = new Set(override.filter(isTypedSoapHeader).map((h) => h.name));
  return [
    ...base.filter((h) => !(isTypedSoapHeader(h) && overrideTypedNames.has(h.name))),
    ...override,
  ];
}

function findInputHeader(operation: Operation, name: string): SoapHeader {
  const headers = operation.inputHeaders ?? [];
  const byName = headers.find((h) => h.name === name);
  if (byName) return byName;
  const byLocal = headers.filter((h) => h.element.local === name);
  if (byLocal.length === 1) return byLocal[0]!;
  throw new Error(`Unknown SOAP header: ${name}`);
}

function serializeSoapHeaders(
  entries: readonly SoapHeaderEntry[],
  operation: Operation,
  types: Types,
  isSoap12: boolean,
): string {
  if (!entries.length) return "";
  const parts: string[] = [];
  for (const entry of entries) {
    if (entry._tag === "RawSoapHeader") {
      if (/^\s*<\?xml\b/i.test(entry.xml))
        throw new Error("Raw SOAP header must not contain an XML declaration");
      parseXml(entry.xml);
      parts.push(entry.xml);
    } else {
      const def = findInputHeader(operation, entry.name);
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

function decodeSoap12Subcode(
  node: XmlNode,
  decodeError: (message: string, cause?: unknown) => ResponseDecodeError,
): string {
  if (node.text.trim()) throw decodeError("Malformed SOAP 1.2 fault subcode");
  const values = node.children.filter((c) => c.namespace === ENV12 && c.local === "Value");
  const subcodes = node.children.filter((c) => c.namespace === ENV12 && c.local === "Subcode");
  if (
    values.length !== 1 ||
    subcodes.length > 1 ||
    values.length + subcodes.length !== node.children.length ||
    values[0]!.children.length > 0
  ) {
    throw decodeError("Malformed SOAP 1.2 fault subcode");
  }
  const valueText = values[0]!.text.trim();
  if (!valueText) throw decodeError("Malformed SOAP 1.2 fault subcode");
  const resolved = expanded(qname(values[0]!, valueText));
  if (subcodes[0]) {
    decodeSoap12Subcode(subcodes[0], decodeError);
  }
  return resolved;
}

function resolveTimeout(config: {
  readonly timeout?: Duration.Input;
  readonly timeoutMs?: number;
}): Duration.Duration {
  if (config.timeout !== undefined) {
    const parsed = Duration.fromInput(config.timeout);
    if (
      Option.isNone(parsed) ||
      !Duration.isFinite(parsed.value) ||
      !Duration.isPositive(parsed.value)
    )
      throw new Error("Invalid timeout or response byte limit");
    return parsed.value;
  }
  if (config.timeoutMs !== undefined) {
    if (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0)
      throw new Error("Invalid timeout or response byte limit");
    return Duration.millis(config.timeoutMs);
  }
  return Duration.seconds(30);
}

/** Rejects published placeholders by name instead of surfacing a bare URL parse failure. */
export function parseEndpoint(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(
      `SOAP endpoint ${JSON.stringify(endpoint)} is not an absolute URL. Set "endpoint" in the client config to the service's HTTP(S) address`,
    );
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Endpoint must be HTTP(S) without embedded credentials");
  return url;
}

export function validateClientConfig(endpoint: string, config: ClientConfig): URL {
  const bytes = config.maxResponseBytes ?? 10 * 1024 * 1024;
  if (!Number.isSafeInteger(bytes) || bytes < 1)
    throw new Error("Invalid timeout or response byte limit");
  resolveTimeout(config);
  const url = parseEndpoint(config.endpoint ?? endpoint);
  if (config.headers && !Effect.isEffect(config.headers)) validateHeaders(config.headers);
  return url;
}

/** Decodes a fault detail; only faults the binding describes may fail the response. */
function decodeFaultDetail<D>(
  detailNode: XmlNode | undefined,
  operation: Operation,
  types: Types,
  faultSchema: Schema.Codec<D>,
): SoapFault<D>["detail"] {
  const unknown = {
    _tag: "UnknownFault" as const,
    xmlName: detailNode ? expanded(detailNode) : null,
  };
  const declared =
    detailNode && operation.faults.find((f) => expanded(f.element) === expanded(detailNode));
  if (!declared) return unknown;
  try {
    return Schema.decodeUnknownSync(faultSchema)({
      _tag: declared.name,
      value: decodeElement(declared.element, detailNode, types),
    });
  } catch (e) {
    if (declared.unbound) return unknown;
    throw e;
  }
}

export function invoke<A, B, D>(
  client: HttpClient.HttpClient,
  operation: Operation,
  types: Types,
  endpoint: string,
  config: ClientConfig,
  input: A,
  outputSchema: Schema.Codec<B>,
  faultSchema: Schema.Codec<D>,
  callOptions?: InvokeOptions,
): Effect.Effect<B, OperationError<D>> {
  const invalid = (message: string, cause?: unknown) =>
    new InputValidationError({
      operation: operation.name,
      message,
      ...(cause !== undefined ? { cause } : {}),
    });
  const decodeError = (message: string, cause?: unknown) =>
    new ResponseDecodeError({
      operation: operation.name,
      message,
      ...(cause !== undefined ? { cause } : {}),
    });

  const isSoap12 = operation.soapVersion === "1.2";
  const envNs = isSoap12 ? ENV12 : ENV;
  const isOneWay = operation.oneWay === true || !operation.output;

  const execute = Effect.suspend(() => {
    const maxBytes = config.maxResponseBytes ?? 10 * 1024 * 1024;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
      return Effect.fail(invalid("Invalid timeout or response byte limit"));
    const timeoutConfig =
      callOptions?.timeout !== undefined
        ? { timeout: callOptions.timeout }
        : {
            ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
            ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
          };
    let timeout: Duration.Duration;
    try {
      timeout = resolveTimeout(timeoutConfig);
    } catch (e) {
      return Effect.fail(invalid(e instanceof Error ? e.message : "Invalid timeout", e));
    }

    const { headers: _configHeaders, soapHeaders: _configSoapHeaders, ...restConfig } = config;
    const effectiveConfig: ClientConfig = {
      ...restConfig,
      ...(callOptions?.endpoint !== undefined ? { endpoint: callOptions.endpoint } : {}),
      ...(callOptions?.timeout !== undefined ? { timeout: callOptions.timeout } : {}),
    };

    return Effect.gen(function* () {
      const baseHeaders: HeaderMap = config.headers
        ? Effect.isEffect(config.headers)
          ? yield* config.headers
          : config.headers
        : {};
      const overrideHeaders: HeaderMap = callOptions?.headers
        ? Effect.isEffect(callOptions.headers)
          ? yield* callOptions.headers
          : callOptions.headers
        : {};
      const baseSoapHeaders = yield* resolveSoapHeaders(config.soapHeaders);
      const overrideSoapHeaders = yield* resolveSoapHeaders(callOptions?.soapHeaders);
      const mergedSoapHeaders = mergeSoapHeaders(baseSoapHeaders, overrideSoapHeaders);

      const req = yield* Effect.try({
        try: () => {
          const url = validateClientConfig(endpoint, effectiveConfig);
          validateHeaders(baseHeaders);
          validateHeaders(overrideHeaders);
          if (/[\r\n"\\]/.test(operation.action)) throw new Error("Invalid SOAPAction");
          const headerXml = serializeSoapHeaders(mergedSoapHeaders, operation, types, isSoap12);
          const body = `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="${envNs}">${headerXml}<s:Body>${encodeElement(operation.input, input, types)}</s:Body></s:Envelope>`;
          let request = HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders(unwrapHeaders(baseHeaders)),
            HttpClientRequest.setHeaders(unwrapHeaders(overrideHeaders)),
          );
          if (isSoap12) {
            const contentType = operation.action
              ? `application/soap+xml; charset=utf-8; action="${operation.action}"`
              : "application/soap+xml; charset=utf-8";
            request = HttpClientRequest.bodyText(request, body, contentType);
          } else {
            request = request.pipe(
              HttpClientRequest.bodyText(body, "text/xml; charset=utf-8"),
              HttpClientRequest.setHeader("SOAPAction", `"${operation.action}"`),
            );
          }
          return request;
        },
        catch: (e) => invalid(e instanceof Error ? e.message : "Invalid input", e),
      });
      const response = yield* client
        .pipe(HttpClient.withScope)
        .execute(req)
        .pipe(
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.mapError(
            (cause) =>
              new TransportError({
                operation: operation.name,
                message: "HTTP transport failed",
                cause,
              }),
          ),
        );
      const responseHeaders: Readonly<Record<string, string>> = { ...response.headers };
      const httpStatusError = () =>
        new HttpStatusError({
          status: response.status,
          operation: operation.name,
          headers: responseHeaders,
        });
      const chunks: Uint8Array[] = [];
      let size = 0;
      yield* response.stream.pipe(
        Stream.catch((cause) =>
          cause._tag === "HttpClientError" && cause.reason._tag === "EmptyBodyError"
            ? Stream.empty
            : Stream.fail(
                new TransportError({
                  operation: operation.name,
                  message: "Response stream failed",
                  cause,
                }),
              ),
        ),
        Stream.runForEach((chunk) => {
          size += chunk.byteLength;
          if (size > maxBytes) return Effect.fail(decodeError("Response byte limit exceeded"));
          chunks.push(chunk);
          return Effect.void;
        }),
      );
      return yield* Effect.try({
        try: () => {
          const nonSuccess = response.status < 200 || response.status >= 300;
          let rawText: string;
          try {
            const buffer = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
              buffer.set(chunk, offset);
              offset += chunk.byteLength;
            }
            rawText = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
          } catch (cause) {
            if (nonSuccess) throw httpStatusError();
            throw decodeError("Malformed response XML", cause);
          }

          if (isOneWay && rawText.trim().length === 0) {
            if (nonSuccess) throw httpStatusError();
            return undefined as B;
          }

          let root: XmlNode;
          try {
            root = parseXml(rawText);
          } catch (cause) {
            if (nonSuccess) throw httpStatusError();
            throw decodeError("Malformed response XML", cause);
          }
          if (root.namespace !== envNs || root.local !== "Envelope") {
            if (nonSuccess) throw httpStatusError();
            throw decodeError(`Expected SOAP ${isSoap12 ? "1.2" : "1.1"} Envelope`);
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
            (isOneWay ? body.children.length > 1 : body.children.length !== 1)
          )
            throw decodeError("Invalid SOAP envelope/body shape");
          if (nodes.length === 2) {
            for (const header of nodes[0]!.children) {
              const mandatory = attr(header, "mustUnderstand", envNs);
              let isMandatory = false;
              if (mandatory !== undefined) {
                if (isSoap12) {
                  if (mandatory === "1" || mandatory === "true") isMandatory = true;
                  else if (mandatory !== "0" && mandatory !== "false")
                    throw decodeError("Invalid mustUnderstand attribute");
                } else {
                  isMandatory = mandatory !== "0";
                }
              }
              if (isMandatory) {
                const declared = operation.outputHeaders?.find(
                  (h) => expanded(h.element) === expanded(header),
                );
                if (!declared) throw decodeError("Unsupported mandatory SOAP header");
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
                decodeElement(declared.element, cleanedHeader, types);
              }
            }
          }

          if (isOneWay && body.children.length === 0) {
            if (nonSuccess) throw httpStatusError();
            return undefined as B;
          }

          const payload = body.children[0]!;
          if (payload.namespace === envNs && payload.local === "Fault") {
            if (isSoap12) {
              const field = (name: string, required = true): XmlNode | undefined => {
                const matches = payload.children.filter(
                  (n) => n.namespace === ENV12 && n.local === name,
                );
                if (matches.length > 1 || (required && matches.length !== 1))
                  throw decodeError("Malformed SOAP 1.2 fault");
                return matches[0];
              };
              if (
                payload.text.trim() ||
                payload.children.some(
                  (n) =>
                    n.namespace !== ENV12 ||
                    !["Code", "Reason", "Node", "Role", "Detail"].includes(n.local),
                )
              )
                throw decodeError("Malformed SOAP 1.2 fault");
              const codeEl = field("Code")!;
              if (codeEl.text.trim()) throw decodeError("Malformed SOAP 1.2 fault");
              const codeValues = codeEl.children.filter(
                (c) => c.namespace === ENV12 && c.local === "Value",
              );
              const codeSubcodes = codeEl.children.filter(
                (c) => c.namespace === ENV12 && c.local === "Subcode",
              );
              if (
                codeValues.length !== 1 ||
                codeSubcodes.length > 1 ||
                codeValues.length + codeSubcodes.length !== codeEl.children.length ||
                codeValues[0]!.children.length > 0 ||
                !codeValues[0]!.text.trim()
              )
                throw decodeError("Malformed SOAP 1.2 fault");
              const codeValue = expanded(qname(codeValues[0]!, codeValues[0]!.text.trim()));
              const subcode = codeSubcodes[0]
                ? decodeSoap12Subcode(codeSubcodes[0], decodeError)
                : undefined;

              const reasonEl = field("Reason")!;
              if (
                reasonEl.text.trim() ||
                reasonEl.children.length === 0 ||
                reasonEl.children.some(
                  (c) => c.namespace !== ENV12 || c.local !== "Text" || c.children.length > 0,
                )
              )
                throw decodeError("Malformed SOAP 1.2 fault");
              const chosenReason =
                reasonEl.children.find((t) => /^en(?:-|$)/i.test(attr(t, "lang", XML_NS) ?? "")) ??
                reasonEl.children[0]!;

              const nodeEl = field("Node", false);
              if (nodeEl && nodeEl.children.length > 0)
                throw decodeError("Malformed SOAP 1.2 fault");
              const roleEl = field("Role", false);
              if (roleEl && roleEl.children.length > 0)
                throw decodeError("Malformed SOAP 1.2 fault");

              const detail = field("Detail", false);
              const detailNode = detail?.children.length === 1 ? detail.children[0] : undefined;
              const decoded = decodeFaultDetail(detailNode, operation, types, faultSchema);
              throw new SoapFault({
                operation: operation.name,
                code: codeValue,
                ...(subcode !== undefined ? { subcode } : {}),
                ...(roleEl !== undefined ? { role: roleEl.text } : {}),
                ...(nodeEl !== undefined ? { node: nodeEl.text } : {}),
                message: chosenReason.text,
                detail: decoded,
              });
            }

            const field = (name: string, required = true): XmlNode | undefined => {
              const matches = payload.children.filter(
                (n) => n.namespace === "" && n.local === name,
              );
              if (matches.length > 1 || (required && matches.length !== 1))
                throw decodeError("Malformed SOAP fault");
              return matches[0];
            };
            const code = field("faultcode")!;
            const message = field("faultstring")!;
            field("faultactor", false);
            if (
              code.children.length ||
              message.children.length ||
              payload.text.trim() ||
              payload.children.some(
                (n) =>
                  n.namespace !== "" ||
                  !["faultcode", "faultstring", "faultactor", "detail"].includes(n.local),
              )
            )
              throw decodeError("Malformed SOAP fault");
            const detail = field("detail", false);
            const detailNode = detail?.children.length === 1 ? detail.children[0] : undefined;
            const decoded = decodeFaultDetail(detailNode, operation, types, faultSchema);
            throw new SoapFault({
              operation: operation.name,
              code: expanded(qname(code, code.text.trim())),
              message: message.text,
              detail: decoded,
            });
          }
          if (nonSuccess) throw httpStatusError();
          if (!operation.output && !operation.oneWay)
            throw decodeError("Expected an empty SOAP Body");
          if (isOneWay || !operation.output) return undefined as B;
          return Schema.decodeUnknownSync(outputSchema)(
            decodeElement(operation.output, payload, types),
          );
        },
        catch: (e) =>
          e instanceof SoapFault || e instanceof HttpStatusError || e instanceof ResponseDecodeError
            ? (e as OperationError<D>)
            : decodeError(e instanceof Error ? e.message : "Invalid response", e),
      });
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new TimeoutError({ operation: operation.name, message: "Request deadline exceeded" }),
          ),
      }),
    );
  });

  return Effect.gen(function* () {
    const startMs = yield* Clock.currentTimeMillis;
    return yield* execute.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const endMs = yield* Clock.currentTimeMillis;
          const durationMs = Math.max(0, endMs - startMs);
          yield* Metric.update(
            Metric.withAttributes(soapDurationMs, { operation: operation.name }),
            durationMs,
          );
          if (Exit.isSuccess(exit)) {
            yield* Metric.update(
              Metric.withAttributes(soapRequestsTotal, {
                operation: operation.name,
                outcome: "ok",
              }),
              1,
            );
            return;
          }
          const failure = Cause.findErrorOption(exit.cause);
          const outcome = Option.isSome(failure)
            ? failure.value._tag
            : Cause.hasInterrupts(exit.cause)
              ? "interrupted"
              : "defect";
          yield* Metric.update(
            Metric.withAttributes(soapRequestsTotal, {
              operation: operation.name,
              outcome,
            }),
            1,
          );
          if (Option.isSome(failure) && failure.value._tag === "SoapFault") {
            yield* Metric.update(
              Metric.withAttributes(soapFaultsTotal, { operation: operation.name }),
              1,
            );
          }
        }),
      ),
    );
  }).pipe(
    Effect.withSpan("soap.invoke", {
      attributes: { "rpc.system": "soap", "rpc.method": operation.name },
    }),
  );
}
