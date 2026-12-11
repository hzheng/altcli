# Shared API contracts

[openapi.yaml](openapi.yaml) describes the host’s versioned HTTP API. Its JSON types
live in [web/src/contracts/](../web/src/contracts/), grouped by workflow, Plan,
Implementation, projects, terminals, launches and assistants. Keep the schema and
types in sync when a route changes. They are maintained by hand.

CLI hooks send correlated lifecycle events to the host. Plan and committed
Implementation agents publish structured result files to the location in their
assignment. The controller validates the result and completion evidence before
advancing. Stage relay uses the reviewer's final outcome line. [Handoff contracts](../docs/SKILLS.md)

Native terminal output uses a separate WebSocket protocol. The iOS client is
reserved for future work. [Terminal protocol](../docs/TERMINAL-PROTOCOL.md) · [iOS scope](../ios/README.md)
