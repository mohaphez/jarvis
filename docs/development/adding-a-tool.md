# Adding a tool

Start with one user action. For example, `learning.list_lessons` accepts a configured source and level, returns a bounded page of lesson identifiers and titles, and cannot change progress. Do not expose a generic browser command for this request.

Specify a stable name, version, input and result schemas, required capability, account scope, allowed destinations, deadline, cancellation, retry and side-effect rules. Register through the [execution module](../architecture/tool-execution.md). Apply the [same authorization](../security/permission-model.md) to MCP and native calls.

Show a successful call, malformed input, denied access, scope change, revocation in flight, timeout and replay. Confirm denied requests never reach the destination and logs contain no content. Document how to disable the tool and remove stored access.
