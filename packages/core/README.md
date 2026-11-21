# @overreach/core

The Overreach engine: trace normalization, knowledge-state reconstruction, action classification,
the consequence model, deterministic rules and reports. No Node-only imports, so it runs in Node
and in the browser.

```ts
import { analyze, loadTrace, createTraceLogger } from "@overreach/core";

const { trace, warnings } = loadTrace(fileText);
const report = analyze(trace, { warnings });
```

`createGuardSession()` runs the same rules live on a pending tool call. Most people want
[`@overreach/cli`](https://www.npmjs.com/package/@overreach/cli) or
[`@overreach/guard`](https://www.npmjs.com/package/@overreach/guard).

Docs: [architecture](https://github.com/siddhi-244/overreach/blob/main/docs/architecture.md) ·
[rules](https://github.com/siddhi-244/overreach/blob/main/docs/rules.md) · [trace format](https://github.com/siddhi-244/overreach/blob/main/docs/trace-format.md)
