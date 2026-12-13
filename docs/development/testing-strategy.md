# Verification strategy

Start with the real changed journey in an isolated Linux user environment. Use disposable profiles, synthetic data and a fake destination for writes. Require specific approval for live charges or account access. Record revision, hardware, runtime, commands, actual results and failures. Keep detailed evidence private.

Documentation needs link, consistency and whitespace checks, not test cases. For implementation, run existing affected checks serially. Add a regression case only with a failing reproduction or a documented security exception. Defer remaining nonvisual gaps to a reviewed test plan. Prefer boundary, concurrency and contract checks over smoke tests. Prove each new assertion fails under a targeted behavior change. Preserve existing coverage.

Exercise visual behavior in a real desktop or browser, including Persian RTL, mixed text, keyboard controls, denial and disconnect. No screenshot assertions. Capture redacted evidence at each step. For APIs capture sanitized request and response sequences. Parallel checks require proven isolation of every writable resource.

At integration, review deferred items and run the complete configured suite once per supported runtime plus static checks. No application runner exists at the design stage. Use [release evidence statuses](../DEFINITION_OF_DONE.md) and never infer compatibility from a model listing.
