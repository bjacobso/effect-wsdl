import assert from "node:assert/strict";
import { Effect } from "effect";
import { declaredFault } from "effect-wsdl/testing";
import { OrdersClient } from "./generated/index.js";
import { OrdersClientMock } from "./generated/testing.js";

// Code under test: it depends on OrdersClient and knows nothing about the mock.
const describeOrder = (orderId: string) =>
  Effect.gen(function* () {
    const orders = yield* OrdersClient;
    const order = yield* orders.getOrder({ orderId });
    return `${order.orderId} is ${order.status}`;
  });

const mock = OrdersClientMock.make({
  getOrder: ({ orderId }) =>
    orderId === "missing"
      ? Effect.fail(declaredFault("OrderNotFound", { orderId }, { message: "Order missing" }))
      : Effect.succeed(OrdersClientMock.sample("getOrder", { orderId, status: "shipped" })),
});

await Effect.runPromise(
  Effect.gen(function* () {
    assert.equal(yield* describeOrder("order-1"), "order-1 is shipped");
    const error = yield* describeOrder("missing").pipe(Effect.flip);
    assert.ok(error._tag === "SoapFault" && error.detail._tag === "OrderNotFound");
  }).pipe(Effect.provide(mock.layer)),
);
const [first] = mock.callsTo("getOrder");
assert.equal(first?.input.orderId, "order-1");
assert.equal(first?.httpHeaders["soapaction"], '"urn:orders/GetOrder"');
console.log(`Mock answered ${mock.calls.length} SOAP requests in memory`);
