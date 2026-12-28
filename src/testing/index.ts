import { Effect, Layer } from "effect";
import type { HttpClient } from "effect/http";
import type { Contract, Operation } from "../model/index.js";
import { makeClient, type RuntimeClient } from "../runtime/client.js";
import type { Types } from "../runtime/codec.js";
import type { ClientConfig } from "../runtime/invoke.js";
import type { Selection } from "../selection.js";
import {
  buildSoapServer,
  ServerConstructionError,
  type SoapHandlerContext,
  type SoapHandlers,
  type SoapResponseEnvelope,
  type SoapServer,
  SoapServerFault,
  type SoapServerOptions,
} from "../server/server.js";
import { sampleElement } from "./sample.js";

export {
  type SoapHandlerContext,
  type SoapResponseEnvelope,
  type SoapServer,
  SoapServerFault,
  soapResponse,
} from "../server/server.js";

/** Never resolved: requests to it are answered by the in-memory server. */
export const MOCK_ENDPOINT = "http://effect-wsdl-mock.invalid/soap";

export interface FaultOptions {
  readonly message?: string;
  readonly code?: string;
  readonly subcode?: string;
  readonly role?: string;
  readonly node?: string;
}
/** A declared fault, by WSDL fault name, with its typed detail. */
export type DeclaredFault<F> = F extends { readonly _tag: infer N; readonly value: infer V }
  ? { readonly _tag: N; readonly value: V; readonly options?: FaultOptions }
  : never;

/** Fail a mock handler with a declared fault and, optionally, its faultstring and code. */
export const declaredFault = <const N extends string, const V>(
  name: N,
  value: V,
  options?: FaultOptions,
): { readonly _tag: N; readonly value: V; readonly options?: FaultOptions } => ({
  _tag: name,
  value,
  ...(options ? { options } : {}),
});

/** One request that reached the mock, recorded before its handler ran. */
export interface MockCall<Name extends string = string, Input = unknown> {
  readonly operation: Name;
  readonly input: Input;
  /** Declared SOAP headers, decoded and keyed by header name. */
  readonly soapHeaders: Readonly<Record<string, unknown>>;
  /** HTTP headers with lowercase names. Includes credentials exactly as sent. */
  readonly httpHeaders: Readonly<Record<string, string>>;
  readonly requestXml: string;
}

interface OperationTypes {
  readonly input: unknown;
  readonly output: unknown;
  readonly fault: unknown;
}
type OperationMap<Ops> = { readonly [K in keyof Ops]: OperationTypes };

export type MockHandler<Op extends OperationTypes> = (
  input: Op["input"],
  context: SoapHandlerContext,
) => Effect.Effect<
  Op["output"] | SoapResponseEnvelope<Op["output"]>,
  DeclaredFault<Op["fault"]> | SoapServerFault
>;
export type MockHandlers<Ops extends OperationMap<Ops>> = {
  readonly [K in keyof Ops]?: MockHandler<Ops[K]>;
};
export type MockCalls<Ops extends OperationMap<Ops>> = {
  readonly [K in keyof Ops & string]: MockCall<K, Ops[K]["input"]>;
}[keyof Ops & string];

export interface MockOptions extends Pick<
  SoapServerOptions,
  "maxRequestBytes" | "maxXmlDepth" | "understoodHeaders"
> {
  /** Configures the client supplied by `layer`, e.g. HTTP or SOAP headers. */
  readonly client?: ClientConfig;
}

export interface ClientMock<Service, Ops extends OperationMap<Ops>> {
  /** The generated client, calling this mock through the full SOAP encode/decode path. */
  readonly layer: Layer.Layer<Service>;
  /** The transport alone, for a client you construct yourself. Any endpoint works. */
  readonly httpClientLayer: Layer.Layer<HttpClient.HttpClient>;
  /** Requests received so far, oldest first. */
  readonly calls: readonly MockCalls<Ops>[];
  readonly callsTo: <K extends keyof Ops & string>(
    operation: K,
  ) => readonly MockCall<K, Ops[K]["input"]>[];
  /** Mount `handleWebRequest` or `httpApp` to serve the mock over real HTTP. */
  readonly server: SoapServer;
}

type AnyHandler = (input: unknown, context: SoapHandlerContext) => Effect.Effect<unknown, unknown>;

const isDeclaredFault = (e: unknown): e is DeclaredFault<{ _tag: string; value: unknown }> =>
  typeof e === "object" && e !== null && "_tag" in e && "value" in e && typeof e._tag === "string";

/** Every operation gets a handler, so unmocked calls are recorded and name themselves. */
function recordingServer(
  contract: Contract,
  selection: Selection,
  handlers: Readonly<Record<string, AnyHandler | undefined>>,
  options: SoapServerOptions,
  label: (operation: string) => string,
  key: (operation: string) => string,
): { readonly server: SoapServer; readonly calls: MockCall[] } {
  const calls: MockCall[] = [];
  const wrap =
    (operation: Operation): AnyHandler =>
    (input, context) => {
      calls.push({
        operation: key(operation.name),
        input,
        soapHeaders: context.headers,
        httpHeaders: Object.fromEntries(context.httpHeaders),
        requestXml: context.requestXml,
      });
      const handler = handlers[operation.name];
      if (!handler)
        return Effect.fail(
          new SoapServerFault({ message: `${label(operation.name)} is not mocked` }),
        );
      return Effect.suspend(() => handler(input, context)).pipe(
        Effect.mapError((error) =>
          !(error instanceof SoapServerFault) && isDeclaredFault(error)
            ? new SoapServerFault({ fault: error._tag, detail: error.value, ...error.options })
            : error,
        ),
      );
    };
  const server = buildSoapServer(
    contract,
    (operations): SoapHandlers => {
      for (const name of Object.keys(handlers))
        if (!operations.some((o) => o.name === name))
          throw new Error(`Unknown SOAP operation handler: ${name}`);
      return Object.fromEntries(operations.map((o) => [o.name, wrap(o)]));
    },
    { ...options, ...selection },
    (operation, reason) => `Mock for ${label(operation)} failed: ${reason}`,
  );
  return { server, calls };
}

/** Used by the generated `testing.ts`; application tests use the object it exports. */
export const makeClientMock =
  <Ops extends OperationMap<Ops>>() =>
  <Service>(definition: {
    readonly layer: (
      config: ClientConfig & { readonly endpoint: string },
    ) => Layer.Layer<Service, never, HttpClient.HttpClient>;
    readonly clientName: string;
    readonly service: string;
    readonly port: string;
    readonly operations: readonly Operation[];
    readonly types: Types;
    readonly names: Readonly<Record<string, string>>;
  }) => {
    const { clientName, names, operations, service, port, types } = definition;
    const wsdlNames = new Map(Object.entries(names).map(([wsdl, method]) => [method, wsdl]));
    const soapVersion = operations[0]?.soapVersion;
    const contract: Contract = {
      ports: [
        {
          service,
          name: port,
          endpoint: MOCK_ENDPOINT,
          operations,
          diagnostics: [],
          ...(soapVersion ? { soapVersion } : {}),
        },
      ],
      types,
      sources: [],
    };
    /** Starts nothing: requests are handled in the calling fiber. Throws on invalid options. */
    const make = (
      handlers: MockHandlers<Ops> = {},
      options: MockOptions = {},
    ): ClientMock<Service, Ops> => {
      const { client, ...serverOptions } = options;
      const { server, calls } = recordingServer(
        contract,
        {},
        Object.fromEntries(
          Object.entries(handlers)
            .filter(([, handler]) => handler !== undefined)
            .map(([method, handler]) => [
              wsdlNames.get(method) ?? method,
              handler as unknown as AnyHandler,
            ]),
        ),
        serverOptions,
        (operation) => `${clientName}.${names[operation]!}`,
        (operation) => names[operation]!,
      );
      const httpClientLayer = server.toHttpClientLayer();
      return {
        layer: definition
          .layer({ ...client, endpoint: client?.endpoint ?? MOCK_ENDPOINT })
          .pipe(Layer.provide(httpClientLayer)),
        httpClientLayer,
        // Handlers and recorded inputs were decoded with the schemas `Ops` was generated from.
        calls: calls as unknown as readonly MockCalls<Ops>[],
        callsTo: <K extends keyof Ops & string>(operation: K) =>
          calls.filter((c) => c.operation === operation) as unknown as readonly MockCall<
            K,
            Ops[K]["input"]
          >[],
        server,
      };
    };
    return {
      make,
      /** One-liner for tests that only need the client service. */
      layer: (handlers: MockHandlers<Ops> = {}, options: MockOptions = {}): Layer.Layer<Service> =>
        Layer.suspend(() => make(handlers, options).layer),
      /**
       * The smallest valid output of an operation, with `overrides` replacing top-level
       * properties. Throws if a required value cannot be derived, e.g. from a pattern facet.
       */
      sample: <K extends keyof Ops & string>(
        operation: K,
        overrides?: Partial<Ops[K]["output"]>,
      ): Ops[K]["output"] => {
        const definition = operations.find((o) => o.name === wsdlNames.get(operation));
        if (!definition) throw new Error(`Unknown operation ${clientName}.${operation}`);
        if (definition.oneWay || !definition.output) return undefined;
        return sampleElement(
          definition.output,
          types,
          overrides as Readonly<Record<string, unknown>> | undefined,
        ) as Ops[K]["output"];
      },
    };
  };

export type RuntimeMockHandler = {
  bivarianceHack(input: unknown, context: SoapHandlerContext): Effect.Effect<unknown, unknown>;
}["bivarianceHack"];

export interface RuntimeMock {
  /** Runtime client connected to the mock. */
  readonly client: RuntimeClient;
  readonly httpClientLayer: Layer.Layer<HttpClient.HttpClient>;
  readonly calls: readonly MockCall[];
  readonly server: SoapServer;
}

/** The same mock for a contract loaded at runtime. Handlers are keyed by WSDL operation name. */
export const makeRuntimeMock = (
  contract: Contract,
  handlers: Readonly<Record<string, RuntimeMockHandler>> = {},
  options: MockOptions & Selection = {},
): Effect.Effect<RuntimeMock, ServerConstructionError> =>
  Effect.gen(function* () {
    const { client: config, service, port, operations, skipUnsupported, ...rest } = options;
    const selection: Selection = {
      ...(service !== undefined ? { service } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(operations !== undefined ? { operations } : {}),
      ...(skipUnsupported !== undefined ? { skipUnsupported } : {}),
    };
    const failure = (e: unknown) =>
      new ServerConstructionError({
        message: e instanceof Error ? e.message : "Cannot construct SOAP mock",
      });
    const { server, calls } = yield* Effect.try({
      try: () =>
        recordingServer(
          contract,
          selection,
          handlers,
          rest,
          (o) => o,
          (o) => o,
        ),
      catch: failure,
    });
    const httpClientLayer = server.toHttpClientLayer();
    const client = yield* makeClient(contract, {
      ...config,
      ...selection,
      endpoint: config?.endpoint ?? MOCK_ENDPOINT,
    }).pipe(Effect.provide(httpClientLayer), Effect.mapError(failure));
    return { client, httpClientLayer, calls, server };
  });
