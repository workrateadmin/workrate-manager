---
name: WorkRate Realtime tool schema
description: Compatibility boundary between OpenAI Realtime function tools and generic function-calling tool definitions.
---

OpenAI's Realtime function-tool schema does not accept the generic function-calling `strict` property. Keep the Realtime tool's JSON Schema parameters, and retain server-side validation and authorization in WorkRate's Assistant route and action layer.

**Why:** The Realtime provider rejected `session.tools[0].strict` as an unknown parameter. OpenAI's Realtime-specific schema lists `type`, `name`, `description`, and `parameters`; the separate generic FunctionTool schema includes `strict`.

**How to apply:** When changing Realtime session tools, validate fields against the Realtime-specific API schema rather than copying generic function-calling options. Keep tenant scoping, approval gates, idempotency, and Zod validation on the WorkRate server.
