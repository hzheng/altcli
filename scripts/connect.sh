#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: scripts/connect.sh [user@]HOST [--port PORT]'
  echo 'Connect to an AltCLI development server over SSH (default port: 8788).'
}
fail() { echo "$1" >&2; usage >&2; exit 1; }

host=''
port=8788
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      [[ $# -ge 2 ]] || fail '--port requires a value.'
      port="$2"
      shift 2
      ;;
    --help|-h) usage; exit 0 ;;
    -*) fail "Unknown option: $1" ;;
    *)
      [[ -z "$host" ]] || fail 'Specify one SSH host.'
      host="$1"
      shift
      ;;
  esac
done
[[ -n "$host" ]] || fail 'Specify an SSH host or user@host.'
if ! [[ "$port" =~ ^[0-9]{1,5}$ ]] || (( 10#$port < 1 || 10#$port > 65535 )); then
  fail 'Port must be an integer from 1 to 65535.'
fi
port=$((10#$port))

printf 'Connecting to %s. Once connected, open http://127.0.0.1:%s/\n' "$host" "$port"
echo 'Keep this terminal open. Press Ctrl+C to close the tunnel.'
# Own the foreground tunnel even when the SSH host normally uses connection sharing.
exec ssh -N -T -S none -o ForkAfterAuthentication=no -o ExitOnForwardFailure=yes \
  -L "127.0.0.1:${port}:127.0.0.1:${port}" "$host"
