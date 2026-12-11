# Native iOS client: reserved

No Swift source, Xcode project, signing configuration, or app target is included.
The current iPhone experience is the responsive web console through Tailscale.

A later native app would read snapshots, issue explicit commands, inspect delivery
state, and submit human decisions to the host controller's versioned HTTP API.
The host already owns tmux access, persistent command records and relay
scheduling. Suspending the iPhone app must not move ownership onto the client.

Start from the [HTTP API](../shared/openapi.yaml) and [JSON contracts](../web/src/contracts/). Decide
pairing/authentication, secure credential storage, push notifications, background
behavior, accessibility, and Swift model generation before implementation.
Do not assume automatic TypeScript-to-Swift translation or a local iOS agent runtime.
Do not give the iOS app a standalone database or authority of its own.
