import { Data } from "effect";

export class ServerConstructionError extends Data.TaggedError("ServerConstructionError")<{
  readonly message: string;
}> {}

export class SoapServerFault extends Data.TaggedError("SoapServerFault")<{
  readonly fault?: string;
  readonly detail?: unknown;
  readonly message?: string;
  readonly code?: string;
  readonly subcode?: string;
  readonly role?: string;
  readonly node?: string;
}> {}
