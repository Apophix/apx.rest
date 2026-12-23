---
"apx.rest": minor
---

Decode SSE across network reads and expose raw fields with `readSseEvents`. Typed streaming methods now accept an abort signal and throw `StreamResponseError` with the original response for failed HTTP requests. Regenerate clients to pick up referenced `text/event-stream` models. Mixed JSON/SSE endpoints keep JSON unless listed in `streamedEndpoints`.
