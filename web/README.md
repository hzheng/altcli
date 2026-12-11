# AltCLI web workspace

This workspace runs the React console and the Node control plane in one Next.js
process. Use Node 24 on the host that owns the tmux socket.

From the repository root:

```bash
node scripts/setup.mjs
npm --prefix web run dev
```

Open `http://127.0.0.1:8787` and enter the token from `web/.env.local`. For a
production build, run `npm --prefix web run build` followed by
`npm --prefix web start`. Both launch modes use `server.ts`, the custom loopback
host that also handles native terminal WebSocket upgrades. Use one backend per
SQLite store. [Host setup](../docs/SETUP.md)

| Path | Responsibility |
| --- | --- |
| `src/components/`, `src/client/` | Console, Projects, agent tools and browser state |
| `src/app/api/v1/` | HTTP routes for observation, confirmed commands and provider lifecycle events |
| `src/server/` | Control plane, workflow store, Git and tmux operations, terminal gateway and app-wide assistants |
| `src/core/`, `src/contracts/` | Workflow rules and portable JSON types |

The browser polls host state. A native terminal streams output over a WebSocket
and sends permitted input over HTTP. The host can fall back to captured text. The
default adapter is tmux. Automated browser tests use the mock adapter and isolated
stores. [Terminal protocol](../docs/TERMINAL-PROTOCOL.md) · [Testing guide](../docs/TESTING.md)
