# Adding a provider

1. Identify whether the adapter supplies voice, reasoning or both. Read [driver contracts](../architecture/provider-drivers.md). Document the official endpoint, supported authentication, billing units, regional availability and retention before making any calls.
2. Declare actual capabilities and audio formats. Validate configuration without exposing credentials. Normalize events and errors at the adapter. Keep provider session IDs out of unrelated modules.
3. Demonstrate English and Persian turns, interruption, a tool request, denial and clean shutdown. Simulate an expired credential, unsupported operation and network loss. Verify that no other provider receives traffic.
4. Record measured latency, cost and limitations. Add the driver to the supported list only after the common journey passes. Document selection and removal without a real key.
