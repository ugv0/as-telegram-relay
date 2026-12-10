#!/usr/bin/env bash
set -eo pipefail

HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-8000}"
RESTART_INTERVAL="${RESTART_INTERVAL_SECONDS:-18000}"

echo "===================================================================="
echo " Starting AS Telegram & Messaging Relay Server (5-Hour Cycle)"
echo " Host: $HOST | Port: $PORT"
echo " Restart Interval: ${RESTART_INTERVAL}s"
echo "===================================================================="

SERVER_PID=""
TUNNEL_PID=""

cleanup() {
    echo "Caught shutdown signal. Terminating child processes cleanly..."
    if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
        kill -TERM "$SERVER_PID" 2>/dev/null || true
    fi
    if [ -n "$TUNNEL_PID" ] && kill -0 "$TUNNEL_PID" 2>/dev/null; then
        kill -TERM "$TUNNEL_PID" 2>/dev/null || true
    fi
    exit 0
}
trap cleanup SIGINT SIGTERM EXIT

start_node_server() {
    node src/server.js &
    SERVER_PID=$!
    echo "Node server PID: $SERVER_PID"

    echo "Waiting for local server to become healthy..."
    for i in $(seq 1 40); do
        if curl -s "http://127.0.0.1:$PORT/health" | grep -q '"status":\s*"ok"'; then
            echo "Server is HEALTHY and ready!"
            return 0
        fi
        sleep 1
    done
    echo "Warning: local health check did not return ok within 40s."
}

publish_endpoint() {
    local public_url="$1"
    echo "Public Edge Relay URL: $public_url"
    echo "$public_url" > endpoint.txt

    curl -s -X POST -H "Content-Type: application/json" -d "{\"url\":\"$public_url\"}" "https://asllm.vercel.app/api/msg?action=set_relay_url" || true

    git config user.name "github-actions[bot]"
    git config user.email "github-actions[bot]@users.noreply.github.com"
    if [ -n "$GH_PAT" ]; then
        git remote set-url origin "https://x-access-token:${GH_PAT}@github.com/ugv0/as-telegram-relay.git"
    fi
    git pull --rebase origin main >/dev/null 2>&1 || true
    git add endpoint.txt
    git commit -m "chore: update live endpoint.txt [skip ci]" || true
    git push origin main || true
}

start_cloudflared_tunnel() {
    if ! command -v cloudflared &> /dev/null; then
        echo "cloudflared not found, skipping tunnel."
        return 1
    fi

    for attempt in 1 2 3 4 5 6; do
        if [ -n "$TUNNEL_PID" ] && kill -0 "$TUNNEL_PID" 2>/dev/null; then
            kill -TERM "$TUNNEL_PID" 2>/dev/null || true
            sleep 1
        fi
        rm -f tunnel.log
        echo "Launching Cloudflare Quick Tunnel (attempt $attempt/6)..."
        cloudflared tunnel --url "http://127.0.0.1:$PORT" --no-autoupdate > tunnel.log 2>&1 &
        TUNNEL_PID=$!

        for i in $(seq 1 45); do
            sleep 1
            if ! kill -0 "$TUNNEL_PID" 2>/dev/null; then
                echo "cloudflared exited early on attempt $attempt."
                break
            fi
            if grep -o "https://[-a-zA-Z0-9@:%._\+~#=]\+\.trycloudflare\.com" tunnel.log | grep -v "api.trycloudflare.com" > /dev/null 2>&1; then
                PUBLIC_URL=$(grep -o "https://[-a-zA-Z0-9@:%._\+~#=]\+\.trycloudflare\.com" tunnel.log | grep -v "api.trycloudflare.com" | head -n 1)
                publish_endpoint "$PUBLIC_URL"
                return 0
            fi
        done

        echo "Tunnel attempt $attempt did not publish URL; retrying in 10s..."
        sleep 10
    done

    echo "Warning: All cloudflared attempts failed."
    return 1
}

start_node_server
start_cloudflared_tunnel || true

echo "Serving real-time requests for $RESTART_INTERVAL seconds (~5 hours)..."
ELAPSED=0
while [ "$ELAPSED" -lt "$RESTART_INTERVAL" ]; do
    sleep 30
    ELAPSED=$((ELAPSED + 30))

    if [ -n "$SERVER_PID" ] && ! kill -0 "$SERVER_PID" 2>/dev/null; then
        echo "Node server died unexpectedly; restarting..."
        start_node_server
    fi

    if command -v cloudflared &> /dev/null; then
        if [ -z "$TUNNEL_PID" ] || ! kill -0 "$TUNNEL_PID" 2>/dev/null; then
            echo "Cloudflare tunnel died mid-cycle; restarting..."
            start_cloudflared_tunnel || true
        fi
    fi
done

echo "5-hour cycle completed. Graceful restart commencing..."
kill -TERM "$SERVER_PID" 2>/dev/null || true
