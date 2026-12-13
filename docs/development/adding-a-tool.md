# Adding a tool

Use a [recipe](skills.md) to change a timer duration or add a trigger. To add a new operation, implement a reviewed native tool in the repository. Jarvis loads recipe data through a fixed registry. It has no mechanism to load Python from a recipe.

## Native tool interface

Use the timer as the example in [`tools.py`](../../src/jarvis/tools.py).

1. Define one operation with a stable name and narrow capability. Implement `ToolArguments` with typed, immutable values, a finite `timeout_seconds`, and `to_json()` for the validated arguments. Have the decoder reject unknown keys, wrong types and out-of-range values before coercion.
2. Register a `NativeTool` in `NATIVE_TOOLS` with the capability, access rule and decoder. Use `ToolAccess.RECIPE` only for an operation suitable for user-installed recipes. `SkillRegistry` validates the binding on import and authorizes it again before dispatch. Keep context access explicit. The current context grant is specific to the built-in English Coach. [`skills.py`](../../src/jarvis/skills.py)
3. Implement `async run(context, progress)`. Keep work bounded, yield during long operations, propagate cancellation and release resources on exit. Keep blocking I/O off the event loop. Recipe tools receive `None` for context. [`tools.py`](../../src/jarvis/tools.py)
4. Report only completed work or measured progress. The job runner accepts printable progress and result text up to 240 UTF-8 bytes each. Keep credentials, raw input, transcripts and exception details out of results and logs. A tool exception or invalid output produces a local failure state. [`jobs.py`](../../src/jarvis/jobs.py)

Verify a valid invocation, malformed input, denied access, cancellation and timeout. Check that a denial stops before the tool runs and progress and result messages contain only the intended local details.

The planned executor covers accounts, external destinations and retries. For operations with remote effects, follow the execution design and permission model before adding any access path. [Tool execution design](../architecture/tool-execution.md) · [Permission model](../security/permission-model.md)
