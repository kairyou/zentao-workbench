# @zentao-workbench/client

Cross-version TypeScript client for ZenTao PMS (tested across versions 12 ~ 22).

## Features

- Automatic REST API v2 / v1 detection with classic JSON route fallback
- Normalized `WorkItemSummary` and `WorkItemDetail` models for tasks, bugs, and stories
- Work-hour effort listing, recording, and editing
- Comments, authenticated image upload, and streaming media downloads
- Scoped project / execution / product / department member queries with strict pagination guards
- Safe error redaction (never echoes passwords or tokens in error messages)

## Usage

```ts
import { NodeZenTaoTransport, ZenTaoClient } from "@zentao-workbench/client";

const client = new ZenTaoClient({
  baseUrl: "https://zentao.example.com/",
  account: "alice",
  password: process.env.ZENTAO_PASSWORD ?? "",
  transport: new NodeZenTaoTransport(),
});

await client.connect();
const tasks = await client.listWorkItems("task");
```

## License

MIT
