import { Schema } from "effect";

const _strict = <S extends Schema.Struct<Schema.Struct.Fields>>(
  schema: S,
): Schema.Codec<S["Type"]> => {
  const keys = new Set(Object.keys(schema.fields));
  const excessKey = Schema.String.check(Schema.makeFilter((k) => !keys.has(k)));
  return Schema.make<Schema.Codec<S["Type"]>>(
    Schema.StructWithRest(schema, [Schema.Record(excessKey, Schema.Never)]).ast,
  );
};

const _isXmlString = (value: string): boolean =>
  !/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(value);

export type XsdDecimal = string;
export const XsdDecimal = Schema.String.check(Schema.isPattern(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/));
export type XsdString = string;
export const XsdString = Schema.String.check(Schema.makeFilter((v) => _isXmlString(v) || "Invalid XML character"));
export type GetOrder = { readonly orderId: XsdString; };
export const GetOrder = _strict(Schema.Struct({ orderId: XsdString }));
export type Status = "pending" | "shipped";
export const Status = Schema.Literals(["pending", "shipped"]);
export type GetOrderResponse = { readonly orderId: XsdString; readonly status: Status; readonly total: XsdDecimal; };
export const GetOrderResponse = _strict(Schema.Struct({ orderId: XsdString, status: Status, total: XsdDecimal }));
export type OrderNotFound = { readonly orderId: XsdString; };
export const OrderNotFound = _strict(Schema.Struct({ orderId: XsdString }));

export type GetOrderInput = GetOrder;
export const GetOrderInput = GetOrder;
export type GetOrderOutput = GetOrderResponse;
export const GetOrderOutput = GetOrderResponse;

export type OrderNotFoundFault = OrderNotFound;
export const OrderNotFoundFault = OrderNotFound;

export const GetOrderFault = Schema.Union([Schema.Struct({ _tag: Schema.Literal("OrderNotFound"), value: OrderNotFoundFault })]);
export type GetOrderFault = typeof GetOrderFault.Type;
