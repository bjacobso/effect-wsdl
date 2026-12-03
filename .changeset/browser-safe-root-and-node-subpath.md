---
"effect-wsdl": minor
---

Make root `effect-wsdl` 100% browser-safe by using Web Crypto (`crypto.subtle`) and `TextEncoder` in `load`/`memoryLoader`, and move Node-specific `nodeLoader` and `sourceRoot` into the new `effect-wsdl/node` subpath export.
