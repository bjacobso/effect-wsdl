import { Context, Effect, Layer } from "effect";
import { HttpClient } from "effect/http";
import { invoke, type ClientConfig, type InvokeOptions, type OperationError } from "effect-wsdl/runtime";
import { types, operations } from "./metadata.js";
import * as S from "./schemas.js";

export interface OrdersClientShape {
  readonly getOrder: (input: S.GetOrderInput, options?: InvokeOptions) => Effect.Effect<S.GetOrderOutput, OperationError<S.GetOrderFault>>;
}

const make = (config: ClientConfig = {}): Effect.Effect<OrdersClientShape, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    return {
      getOrder: (input: S.GetOrderInput, options?: InvokeOptions) => invoke(http, operations[0]!, types, "http://localhost:8080/soap/orders", config, input, S.GetOrderOutput, S.GetOrderFault, options),
    };
  });

export class OrdersClient extends Context.Service<
  OrdersClient,
  OrdersClientShape
>()("effect-wsdl/{urn:orders}Orders/OrdersSoap") {
  static readonly make = make;
  static readonly layer = (config: ClientConfig = {}) => Layer.effect(OrdersClient, make(config));
  static readonly layerTest = (handlers: Partial<OrdersClientShape> = {}) =>
    Layer.succeed(OrdersClient, {
      getOrder: handlers["getOrder"] ?? (() => Effect.die(new Error("OrdersClient.getOrder is not mocked in layerTest"))),
    });
}
