export {
  makeClient,
  type RuntimeClient,
  type RuntimeClientOptions,
  type RuntimeFault,
  type RuntimeOperation,
} from "./client.js";
export { schemaFor } from "./codec.js";
export * from "./errors.js";
export {
  type ClientConfig,
  type HeaderMap,
  type HeadersInput,
  type HeaderValue,
  type InvokeOptions,
  invoke,
  type RawSoapHeader,
  rawSoapHeader,
  type SoapHeaderEntry,
  type SoapHeadersInput,
  type SoapHeadersRecord,
  type SoapHeaderValue,
  soapDurationMs,
  soapFaultsTotal,
  soapRequestsTotal,
  type TypedSoapHeader,
  typedSoapHeader,
} from "./invoke.js";
export {
  type XmlAttribute,
  XmlElement,
  xmlAny,
  xmlElement,
  type XmlPrefix,
  xmlToString,
} from "./xml-element.js";
export {
  WSSE_BASE64_ENCODING,
  WSSE_NS,
  WSSE_PASSWORD_DIGEST,
  WSSE_PASSWORD_TEXT,
  WSU_NS,
  type WsseUsernameTokenOptions,
  wsseUsernameToken,
} from "./wsse.js";
