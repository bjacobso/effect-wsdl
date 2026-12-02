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
import { expanded, type Operation } from "../model/index.js";
import { attr, ENV, parseXml, qname, type XmlNode } from "../xml.js";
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

export interface ClientConfig {
  readonly endpoint?: string;
  readonly timeout?: Duration.Input;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly headers?: HeadersInput;
}

export interface InvokeOptions {
  readonly endpoint?: string;
  readonly timeout?: Duration.Input;
  readonly headers?: HeadersInput;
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

export function validateClientConfig(endpoint: string, config: ClientConfig): URL {
  const bytes = config.maxResponseBytes ?? 10 * 1024 * 1024;
  if (!Number.isSafeInteger(bytes) || bytes < 1)
    throw new Error("Invalid timeout or response byte limit");
  resolveTimeout(config);
  const url = new URL(config.endpoint ?? endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Endpoint must be HTTP(S) without embedded credentials");
  if (config.headers && !Effect.isEffect(config.headers)) validateHeaders(config.headers);
  return url;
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

    const { headers: _configHeaders, ...restConfig } = config;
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
      const req = yield* Effect.try({
        try: () => {
          const url = validateClientConfig(endpoint, effectiveConfig);
          validateHeaders(baseHeaders);
          validateHeaders(overrideHeaders);
          if (/[\r\n"\\]/.test(operation.action)) throw new Error("Invalid SOAPAction");
          const body = `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="${ENV}"><s:Body>${encodeElement(operation.input, input, types)}</s:Body></s:Envelope>`;
          return HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders(unwrapHeaders(baseHeaders)),
            HttpClientRequest.setHeaders(unwrapHeaders(overrideHeaders)),
            HttpClientRequest.bodyText(body, "text/xml; charset=utf-8"),
            HttpClientRequest.setHeader("SOAPAction", `"${operation.action}"`),
          );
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
        Stream.mapError(
          (cause) =>
            new TransportError({
              operation: operation.name,
              message: "Response stream failed",
              cause,
            }),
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
          let root: XmlNode;
          try {
            const buffer = new Uint8Array(size);
            let offset = 0;
            for (const chunk of chunks) {
              buffer.set(chunk, offset);
              offset += chunk.byteLength;
            }
            root = parseXml(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
          } catch (cause) {
            if (response.status < 200 || response.status >= 300) throw httpStatusError();
            throw decodeError("Malformed response XML", cause);
          }
          const nonSuccess = response.status < 200 || response.status >= 300;
          if (root.namespace !== ENV || root.local !== "Envelope") {
            if (nonSuccess) throw httpStatusError();
            throw decodeError("Expected SOAP 1.1 Envelope");
          }
          const nodes = root.children;
          const body = nodes.at(-1);
          if (
            root.text.trim() ||
            !body ||
            body.namespace !== ENV ||
            body.local !== "Body" ||
            nodes.length > 2 ||
            (nodes.length === 2 && (nodes[0]?.namespace !== ENV || nodes[0]?.local !== "Header")) ||
            body.text.trim() ||
            body.children.length !== 1
          )
            throw decodeError("Invalid SOAP envelope/body shape");
          if (nodes.length === 2)
            for (const header of nodes[0]!.children) {
              const mandatory = attr(header, "mustUnderstand", ENV);
              if (mandatory !== undefined && mandatory !== "0")
                throw decodeError("Unsupported mandatory SOAP header");
            }
          const payload = body.children[0]!;
          if (payload.namespace === ENV && payload.local === "Fault") {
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
            const declared =
              detailNode &&
              operation.faults.find((f) => expanded(f.element) === expanded(detailNode));
            const decoded =
              declared && detailNode
                ? Schema.decodeUnknownSync(faultSchema)({
                    _tag: declared.name,
                    value: decodeElement(declared.element, detailNode, types),
                  })
                : {
                    _tag: "UnknownFault" as const,
                    xmlName: detailNode ? expanded(detailNode) : null,
                  };
            throw new SoapFault({
              operation: operation.name,
              code: expanded(qname(code, code.text.trim())),
              message: message.text,
              detail: decoded,
            });
          }
          if (nonSuccess) throw httpStatusError();
          if (!operation.output)
            throw new Error(`One-way operation ${operation.name} not yet implemented`);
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
