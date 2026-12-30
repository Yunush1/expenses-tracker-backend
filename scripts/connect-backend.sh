#!/usr/bin/env bash
# Runs on the GitHub runner only. Credentials come from the production
# environment and are never passed to the remote script or printed.
set -euo pipefail
umask 077

fail() { printf '::error::%s\n' "$*" >&2; exit 1; }

for name in SSH_HOST SSH_USER SSH_KEY SSH_HOST_FINGERPRINT GITHUB_SHA DEPLOY_PATH APP_PORT SSH_PORT PM2_APP_NAME; do
  [[ -n "${!name:-}" ]] || fail "Required production configuration is missing: $name."
done

[[ "$SSH_HOST" =~ ^[A-Za-z0-9][A-Za-z0-9.:-]*$ ]] || fail "SSH_HOST must be a single hostname or IP address."
[[ "$SSH_USER" == astrowala ]] || fail "SSH_USER must be astrowala, the existing non-root Splitly checkout and PM2 owner."
[[ "$SSH_HOST_FINGERPRINT" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || fail "Set SSH_HOST_FINGERPRINT to the trusted host key's SHA256 fingerprint."
[[ "$SSH_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && (( SSH_PORT <= 65535 )) || fail "SSH_PORT is invalid."
[[ "$APP_PORT" == 6900 ]] || fail "APP_PORT must be 6900 for Splitly's backend on the migrated VPS. The listener on 6000 belongs to another app."
[[ "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]] || fail "GITHUB_SHA must be the full tested commit SHA."
[[ "$DEPLOY_PATH" == /home/astrowala/expenses-tracker-backend ]] || fail "DEPLOY_PATH must be /home/astrowala/expenses-tracker-backend on the migrated VPS."
[[ "$PM2_APP_NAME" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ && "$PM2_APP_NAME" != all ]] || fail "Set PM2_APP_NAME to the verified single Splitly process name, not all."
[[ "$SSH_KEY" == *"-----BEGIN "*PRIVATE\ KEY-----* && "$SSH_KEY" == *"-----END "*PRIVATE\ KEY-----* ]] || fail "SSH_KEY must hold the whole private key, not its public half."

tmp="$(mktemp -d)"
agent_started=0
cleanup() {
  if (( agent_started )); then ssh-agent -k >/dev/null 2>&1 || true; fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# The key scan is not the trust source. Accept only a key whose fingerprint
# matches the value obtained independently on the trusted server console.
# Never use StrictHostKeyChecking=no, accept-new, or an unverified scan.
if ! ssh-keyscan -T 10 -p "$SSH_PORT" "$SSH_HOST" > "$tmp/scanned" 2>/dev/null; then
  fail "Unable to obtain the configured server's SSH host public key."
fi
host_field="$SSH_HOST"
if [[ "$SSH_PORT" != 22 ]]; then host_field="[$SSH_HOST]:$SSH_PORT"; fi
: > "$tmp/known_hosts"
while read -r scanned_host algorithm key rest; do
  [[ -n "$algorithm" && -n "$key" && "$scanned_host" != \#* ]] || continue
  fingerprint="$(printf '%s %s\n' "$algorithm" "$key" | ssh-keygen -E sha256 -lf - 2>/dev/null | awk '{print $2}')" || continue
  if [[ "$fingerprint" == "$SSH_HOST_FINGERPRINT" ]]; then
    printf '%s %s %s\n' "$host_field" "$algorithm" "$key" >> "$tmp/known_hosts"
  fi
done < "$tmp/scanned"
[[ -s "$tmp/known_hosts" ]] || fail "SSH host key does not match the independently trusted fingerprint. Stop and verify the host."

printf '%s\n' "$SSH_KEY" > "$tmp/key"
chmod 600 "$tmp/key"
cat > "$tmp/askpass" <<'ASKPASS'
#!/bin/sh
printf '%s\n' "${SSH_PASSPHRASE:-}"
ASKPASS
chmod 700 "$tmp/askpass"

# Existing encrypted and unencrypted keys both work without exposing a
# passphrase on argv or changing SSH authentication settings on the VPS.
eval "$(ssh-agent -s)" >/dev/null
agent_started=1
if ! SSH_ASKPASS="$tmp/askpass" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 timeout 20s ssh-add "$tmp/key" </dev/null >/dev/null 2>&1; then
  fail "Could not load SSH_KEY. Check the existing key and SSH_PASSPHRASE in GitHub production secrets."
fi
unset SSH_KEY SSH_PASSPHRASE
rm -f -- "$tmp/askpass"

# Each positional value has already passed a strict alphabet check. Only
# these four non-secret deployment values reach the server; the ssh-agent
# is not forwarded and production environment files remain server-held.
ssh -F /dev/null \
  -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$tmp/known_hosts" -o GlobalKnownHostsFile=/dev/null \
  -o IdentitiesOnly=yes -i "$tmp/key" -o ForwardAgent=no \
  -o ClearAllForwardings=yes -o ConnectTimeout=15 \
  -o ServerAliveInterval=15 -o ServerAliveCountMax=4 \
  -p "$SSH_PORT" -l "$SSH_USER" "$SSH_HOST" \
  "bash -s -- $GITHUB_SHA $DEPLOY_PATH $APP_PORT $PM2_APP_NAME" < scripts/deploy-backend.sh
