#!/usr/bin/env bash
# Both e2e tiers. Non-zero if any driver fails.
set -uo pipefail
cd "$(dirname "$0")/.."

# A server left running from an earlier run answers first, and the drivers then grade it
# instead of this build. /dev/tcp rather than lsof, which CI images do not all carry. Both
# stacks: Vite listens on localhost, which can be IPv6 only.
for port in 8099 5173 5174; do
    for host in 127.0.0.1 ::1; do
        if (exec 3<>"/dev/tcp/$host/$port") 2>/dev/null; then
            echo "e2e: port $port is already in use on $host; stop that process first" >&2
            exit 1
        fi
    done
done

fail=0
pids=()
# A failing driver's own words, where CI shows them: its log stays behind on the runner.
failed() {
    echo "FAIL  $1  ($2)"
    tail -n 25 "$2" | sed 's/^/      /'
    fail=1
}
# A drive that passed against the wrong brain hasn't passed: brain.cjs reads the tools the
# drive's requests declared from the stub, which keeps them until the next drive's reset.
graded() {
    if node e2e/brain.cjs >> "$2" 2>&1; then
        echo "PASS  $1"
    else
        failed "$1" "$2"
    fi
}
# Wait for the server started as `$4`, or stop: drivers run against a server that never came up
# only fail obscurely, and one that exited leaves its port to whatever else answers there.
await() {
    for _ in $(seq "$2"); do
        kill -0 "$4" 2>/dev/null || break
        curl -sf -o /dev/null "$1" && return 0
        sleep 1
    done
    echo "e2e: $1 did not answer from the server this run started (see $3)" >&2
    exit 1
}
# Each server runs in its own process group, so stopping the group takes npm and the vite it
# started together; killing npm alone leaves vite answering the next run.
set -m
cleanup() {
    for p in "${pids[@]:-}"; do kill -- -"$p" 2>/dev/null || true; done
}
trap cleanup EXIT

node e2e/stub.cjs > /tmp/olit-e2e-stub.log 2>&1 & pids+=($!)
await http://127.0.0.1:8099/__seen 10 /tmp/olit-e2e-stub.log "$!"

GALAXY_ROOT=http://127.0.0.1:8099 LLM_PROVIDER=ollama LLM_ROOT=http://127.0.0.1:8099 \
  LLM_PATH=/v1 LLM_KEY=stub LLM_MODEL=stub-model \
  LLM_CONTEXT_WINDOW=64000 LLM_KEEP_RECENT_TOKENS=50 \
  npm run dev -w @galaxyproject/olit -- --port 5173 --strictPort > /tmp/olit-e2e-dev.log 2>&1 & pids+=($!)
await http://localhost:5173/ 40 /tmp/olit-e2e-dev.log "$!"

ran=""
for d in confirm session unsaved-visualization approval-gate ratelimit visualization-artifact artifact-survives-switch artifact-restore-newest run-python; do
    ran="$ran $d"
    curl -sf -o /dev/null http://127.0.0.1:8099/__reset
    if LLM_CONTEXT_WINDOW=64000 node "olit/e2e/$d-drive.cjs" > "/tmp/olit-e2e-$d.log" 2>&1; then
        graded "$d" "/tmp/olit-e2e-$d.log"
    else
        failed "$d" "/tmp/olit-e2e-$d.log"
    fi
done

# The core under a flavor that adds nothing, launched on the current history. The drives
# above are Olit's, so this is what fails when the core starts leaning on Olit.
GALAXY_ROOT=http://127.0.0.1:8099 LLM_PROVIDER=ollama LLM_ROOT=http://127.0.0.1:8099 \
  LLM_PATH=/v1 LLM_KEY=stub LLM_MODEL=stub-model \
  LLM_CONTEXT_WINDOW=64000 LLM_KEEP_RECENT_TOKENS=50 \
  npm run dev -w @galaxyproject/orbit-browser-bare > /tmp/olit-e2e-bare-dev.log 2>&1 & pids+=($!)
await http://localhost:5174/ 120 /tmp/olit-e2e-bare-dev.log "$!"
ran="$ran bare"
curl -sf -o /dev/null http://127.0.0.1:8099/__reset
if node e2e/bare-drive.cjs > /tmp/olit-e2e-bare.log 2>&1; then
    graded bare /tmp/olit-e2e-bare.log
else
    failed bare /tmp/olit-e2e-bare.log
fi
for d in reload tabs recovery; do
    ran="$ran $d"
    curl -sf -o /dev/null http://127.0.0.1:8099/__reset
    if APP_URL=http://localhost:5174/ node "e2e/$d-drive.cjs" > "/tmp/olit-e2e-$d.log" 2>&1; then
        graded "$d" "/tmp/olit-e2e-$d.log"
    else
        failed "$d" "/tmp/olit-e2e-$d.log"
    fi
done

# The built bundle, served the way Galaxy serves it: the stub renders the host page and
# the plugin static path, so these drivers get the credentials modal and the agent both.
# The build must not carry the dev env, or LLM_PROVIDER suppresses the modal.
if ! env -u LLM_PROVIDER -u LLM_ROOT -u LLM_MODEL -u LLM_KEY npm run build > /tmp/olit-e2e-build.log 2>&1; then
    echo "e2e: the build failed (see /tmp/olit-e2e-build.log)" >&2
    exit 1
fi

for d in credentials artifact-pane artifact-resize provider-switch galaxy-boot galaxy-frame saved-visualization saved-session chat-lifecycle element unsaved-changes reset persistence python-isolation; do
    ran="$ran $d"
    curl -sf -o /dev/null http://127.0.0.1:8099/__reset
    if node "olit/e2e/$d-drive.cjs" > "/tmp/olit-e2e-$d.log" 2>&1; then
        graded "$d" "/tmp/olit-e2e-$d.log"
    else
        failed "$d" "/tmp/olit-e2e-$d.log"
    fi
done

# The credential lock in run_python's realm only shows in Firefox and WebKit, which attach
# Galaxy's SameSite-less cookie to a credentialed request from an opaque origin.
for browser in firefox webkit; do
    curl -sf -o /dev/null http://127.0.0.1:8099/__reset
    if BROWSER=$browser node olit/e2e/python-isolation-drive.cjs > "/tmp/olit-e2e-python-isolation-$browser.log" 2>&1; then
        graded "python-isolation ($browser)" "/tmp/olit-e2e-python-isolation-$browser.log"
    else
        failed "python-isolation ($browser)" "/tmp/olit-e2e-python-isolation-$browser.log"
    fi
done

# Run the chat drive in Firefox and WebKit too; WebKit reports the wrong sender for some messages.
for browser in firefox webkit; do
    curl -sf -o /dev/null http://127.0.0.1:8099/__reset
    if BROWSER=$browser node olit/e2e/chat-lifecycle-drive.cjs > "/tmp/olit-e2e-chat-lifecycle-$browser.log" 2>&1; then
        echo "PASS  chat-lifecycle ($browser)"
    else
        failed "chat-lifecycle ($browser)" "/tmp/olit-e2e-chat-lifecycle-$browser.log"
    fi
done

for browser in firefox webkit; do
    curl -sf -o /dev/null http://127.0.0.1:8099/__reset
    if BROWSER=$browser node olit/e2e/element-drive.cjs > "/tmp/olit-e2e-element-$browser.log" 2>&1; then
        echo "PASS  element ($browser)"
    else
        failed "element ($browser)" "/tmp/olit-e2e-element-$browser.log"
    fi
done

# Derived from what is on disk, so a driver this script forgets to run is named here
# instead of vanishing. These need a real Galaxy; a green run above is not coverage of them.
echo
for f in e2e/*-drive.cjs olit/e2e/*-drive.cjs; do
    d=$(basename "$f" -drive.cjs)
    case " $ran " in *" $d "*) continue;; esac
    printf '  SKIP  %-22s not run here: it needs a real Galaxy (see the header of %s)\n' "$d" "$f"
done

exit $fail
