import { makeClientMock } from "effect-wsdl/testing";
import { OrdersClient } from "./client.js";
import { names, operations, types } from "./metadata.js";
import type * as S from "./schemas.js";

export interface OrdersClientMockOperations {
  readonly getOrder: { readonly input: S.GetOrderInput; readonly output: S.GetOrderOutput; readonly fault: S.GetOrderFault };
}

/** In-memory SOAP server and client for tests. Import this file only from tests. */
export const OrdersClientMock = makeClientMock<OrdersClientMockOperations>()({
  layer: (config) => OrdersClient.layer(config),
  clientName: "OrdersClient",
  service: "{urn:orders}Orders",
  port: "OrdersSoap",
  operations,
  types,
  names,
});
