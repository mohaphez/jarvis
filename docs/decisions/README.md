# Architecture decisions

These are design commitments, not compatibility results. Record a superseding decision when the tradeoff changes.

| Choice | Reason and cost | Revisit when |
| --- | --- | --- |
| Linux first, one Python application with restricted tool processes | Keeps audio coordination local. A separate process alone does not restrict access, so tools need enforceable OS limits. | A second platform has a maintainer and real test hardware. |
| Separate voice and reasoning drivers | A live session may delegate to a different model. Capability negotiation costs more than hardcoding one SDK. | The second provider reveals a missing operation. |
| Try OpenCode before direct billing | Avoid buying access before testing existing entitlement. Pipecat is a candidate, not an internal contract. | A controlled voice trial fails or adds excessive delay. |
| Local Markdown plus derived SQLite search | Users can inspect and edit notes. Reindexing must handle changes and deletions. | Measured retrieval misses justify semantic search. |
| One authorization path for native and MCP requests | Prevents a lower-trust route bypassing local approval. Unsupported operations stay unavailable. | A new operation needs a narrower grant. |
| Teaching independent of accounts | Practice survives login failures and site changes. A source must report unavailable features explicitly. | A second source needs a different data shape. |
