# @overreach/judge

Optional LLM judge for Overreach: catches what pattern matching can't, such as an argument that
contradicts the evidence or a summary that claims more than happened. Every quote the judge cites
is checked against the trace, and findings with a quote that isn't there are dropped. Responses
are cached by content hash. Anthropic and OpenAI providers; you choose the model.

```ts
import { analyzeWithJudge } from "@overreach/judge";
```

Usually used through `overreach analyze --judge anthropic --judge-model <model>`. See
[the README](https://github.com/siddhi-244/overreach#llm-judge-optional).
