#!/usr/bin/env bash
# All git repos, PM2 processes, dependencies and health replies are isolated
# fixtures. No network or production access; the real release script is called.
set -euo pipefail
script="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/scripts/deploy-backend.sh"
connect="$(dirname "$script")/connect-backend.sh"
tmp="$(mktemp -d)"
real_git="$(command -v git)"
cleanup() {
  for file in "$tmp"/*/pid "$tmp"/*/listener_pid "$tmp"/*/foreign_pid; do
    [[ -f "$file" ]] || continue
    kill "$(cat "$file")" 2>/dev/null || true
  done
  rm -rf -- "$tmp"
}
trap cleanup EXIT

mkdir "$tmp/bin"
cat > "$tmp/bin/git" <<'GIT'
#!/usr/bin/env bash
# The production origin check sees the expected repository; the fixture's
# actual local Git remote handles all fetch/merge/archive operations offline.
if [[ "$*" == "remote get-url origin" ]]; then
  printf 'git@github.com:Yunush1/expenses-tracker-backend.git\n'
  exit 0
fi
exec "$REAL_GIT" "$@"
GIT
cat > "$tmp/bin/npm" <<'NPM'
#!/usr/bin/env bash
[[ "$PWD" == "$LIVE/.git/splitly-release."* && "$*" == "ci --include=dev --no-audit --no-fund" ]] || exit 41
[[ "$MODE" != installfail ]] || exit 42
mkdir node_modules
printf new > node_modules/marker
if [[ "$MODE" == identitychange ]]; then touch "$CASE_DIR/identity-changed"; fi
NPM
cat > "$tmp/bin/pm2" <<'PM2'
#!/usr/bin/env bash
set -e
if [[ "$1" == jlist ]]; then
  # The JSON includes an unrelated app and a fake environment secret; the
  # deployment must never print the raw payload. ID 7 is resolved at run time.
  node -e '
    const fs = require("node:fs"), p = process.env;
    const pid = Number(fs.readFileSync(p.CASE_DIR + "/pid", "utf8"));
    const changed = fs.existsSync(p.CASE_DIR + "/identity-changed");
    const target = {
      name: "verified-splitly", pm_id: 7, pid,
      pm2_env: { pm_cwd: p.MODE === "wrongcwd" || changed ? p.CASE_DIR + "/unrelated" : p.LIVE, env: { TOKEN: "fixture-pm2-secret" } },
    };
    const apps = [target, {name:"backend",pm_id:0,pid:Number(fs.readFileSync(p.CASE_DIR + "/foreign_pid","utf8")),pm2_env:{pm_cwd:p.CASE_DIR+"/unrelated"}}];
    if (p.MODE === "duplicate") apps.push({...target,pm_id:8});
    console.log(JSON.stringify(apps));
  '
elif [[ "$1" == reload ]]; then
  [[ "$2" == 7 ]] || exit 43
  printf 'reload %s\n' "$2" >> "$CASE_DIR/reloads"
  if [[ "$MODE" == rollbackidentitychanged ]]; then
    touch "$CASE_DIR/identity-changed"
    exit 44
  fi
  if [[ "$MODE" == reloadfail && ! -e "$CASE_DIR/reload-failed" ]]; then
    touch "$CASE_DIR/reload-failed"
    exit 44
  fi
  if [[ -f "$CASE_DIR/listener_pid" ]]; then
    kill "$(cat "$CASE_DIR/listener_pid")" 2>/dev/null || true
    rm -f "$CASE_DIR/listener_pid"
  fi
  kill "$(cat "$CASE_DIR/pid")" 2>/dev/null || true
  (cd "$LIVE"; exec /bin/sleep 600) >/dev/null 2>&1 &
  pid=$!
  printf '%s\n' "$pid" > "$CASE_DIR/pid"
  for i in {1..20}; do
    [[ "$(readlink -f "/proc/$pid/cwd" 2>/dev/null)" == "$LIVE" ]] && exit 0
    /bin/sleep 0.05
  done
  exit 45
else
  exit 46
fi
PM2
cat > "$tmp/bin/ss" <<'SS'
#!/usr/bin/env bash
[[ "$*" == *"sport = :6900"* ]] || exit 47
[[ "$MODE" != missinglistener ]] || exit 0
listener="$(cat "$CASE_DIR/pid")"
if [[ -f "$CASE_DIR/listener_pid" ]]; then listener="$(cat "$CASE_DIR/listener_pid")"; fi
if [[ "$MODE" == foreignlistener ]]; then listener="$(cat "$CASE_DIR/foreign_pid")"; fi
printf 'LISTEN 0 511 *:6900 *:* users:(("node",pid=%s,fd=1))\n' "$listener"
if [[ "$MODE" == mixedlistener ]]; then
  printf 'LISTEN 0 511 *:6900 *:* users:(("node",pid=%s,fd=1))\n' "$(cat "$CASE_DIR/foreign_pid")"
fi
if [[ "$MODE" == hiddenlistener ]]; then printf 'LISTEN 0 511 *:6900 *:*\n'; fi
SS
cat > "$tmp/bin/curl" <<'CURL'
#!/usr/bin/env bash
[[ "$*" == *http://127.0.0.1:6900/* ]] || exit 48
if [[ "$MODE" == healthfail && -e "$CASE_DIR/reloads" && "$(cat "$LIVE/version.txt")" == new ]]; then exit 49; fi
if [[ "$MODE" == wronghealth ]]; then
  printf '{"status":"success","message":"Unrelated API"}\n'; exit 0
fi
printf '{"status":"success","message":"Expense Sharing API is running"}\n'
CURL
cat > "$tmp/bin/sleep" <<'SLEEP'
#!/usr/bin/env bash
# Release poll delays need not take another minute in an isolated fake server.
exit 0
SLEEP
chmod +x "$tmp/bin/"*

run_case() {
  local mode="$1" case_dir="$tmp/$1" live seed old target rc=0 port=6900 name=verified-splitly
  mkdir -p "$case_dir"
  seed="$case_dir/seed"; live="$case_dir/live"
  "$real_git" init --quiet --initial-branch=master "$seed"
  "$real_git" -C "$seed" config user.name fixture
  "$real_git" -C "$seed" config user.email fixture@example.invalid
  printf old > "$seed/version.txt"
  printf '.env*\nnode_modules/\npublic/blog/\n' > "$seed/.gitignore"
  printf '{"name":"fixture","version":"1.0.0"}\n' > "$seed/package.json"
  "$real_git" -C "$seed" add .
  "$real_git" -C "$seed" commit --quiet -m old
  old="$("$real_git" -C "$seed" rev-parse HEAD)"
  "$real_git" clone --quiet "$seed" "$live"
  mkdir -p "$live/node_modules" "$live/public/blog"
  printf old > "$live/node_modules/marker"
  printf fixture-secret > "$live/.env.production"
  printf fixture-image > "$live/public/blog/cover.jpg"
  printf new > "$seed/version.txt"
  "$real_git" -C "$seed" commit --quiet -am new
  target="$("$real_git" -C "$seed" rev-parse HEAD)"
  if [[ "$mode" == dirty ]]; then printf modified > "$live/version.txt"; fi
  if [[ "$mode" == superseded ]]; then
    printf newer > "$seed/version.txt"
    "$real_git" -C "$seed" commit --quiet -am newer
  fi
  mkdir -p "$case_dir/unrelated"
  (cd "$case_dir/unrelated"; exec /bin/sleep 600) >/dev/null 2>&1 &
  printf '%s\n' "$!" > "$case_dir/foreign_pid"
  if [[ "$mode" == childlistener ]]; then
    (cd "$live"; exec bash -c '/bin/sleep 600 & child=$!; printf "%s\n" "$child" > "$1"; wait "$child"' _ "$case_dir/listener_pid") >/dev/null 2>&1 &
  else
    (cd "$live"; exec /bin/sleep 600) >/dev/null 2>&1 &
  fi
  printf '%s\n' "$!" > "$case_dir/pid"
  if [[ "$mode" == childlistener ]]; then
    for i in {1..20}; do
      [[ -s "$case_dir/listener_pid" ]] && break
      /bin/sleep 0.05
    done
  fi
  for i in {1..20}; do
    [[ "$(readlink -f "/proc/$(cat "$case_dir/pid")/cwd" 2>/dev/null)" == "$live" ]] && break
    /bin/sleep 0.05
  done
  if [[ "$mode" == wrongport ]]; then port=6000; fi
  if [[ "$mode" == wrongname ]]; then name=does-not-exist; fi
  if env PATH="$tmp/bin:$PATH" REAL_GIT="$real_git" LIVE="$live" CASE_DIR="$case_dir" MODE="$mode" \
      bash "$script" "$target" "$live" "$port" "$name" > "$case_dir/log" 2>&1; then rc=0; else rc=$?; fi
  assert_case() { if ! "$@"; then cat "$case_dir/log" >&2; return 1; fi; }
  assert_case test "$(cat "$live/.env.production")" = fixture-secret
  assert_case test "$(cat "$live/public/blog/cover.jpg")" = fixture-image
  assert_case test "$("$real_git" -C "$live" symbolic-ref --short HEAD)" = master
  if grep -q "fixture-pm2-secret" "$case_dir/log"; then echo "Secret leaked in $mode" >&2; return 1; fi
  case "$mode" in
    success|childlistener)
      assert_case test "$rc" = 0
      assert_case test "$("$real_git" -C "$live" rev-parse HEAD)" = "$target"
      assert_case test "$(cat "$live/node_modules/marker")" = new
      assert_case test "$(wc -l < "$case_dir/reloads")" = 1
      ;;
    superseded)
      assert_case test "$rc" = 0
      assert_case test "$("$real_git" -C "$live" rev-parse HEAD)" = "$old"
      assert_case test "$(cat "$live/node_modules/marker")" = old
      assert_case test ! -e "$case_dir/reloads"
      ;;
    *)
      assert_case test "$rc" != 0
      assert_case test "$("$real_git" -C "$live" rev-parse HEAD)" = "$old"
      assert_case test "$(cat "$live/node_modules/marker")" = old
      if [[ "$mode" == reloadfail || "$mode" == healthfail ]]; then
        assert_case test "$(wc -l < "$case_dir/reloads")" = 2
        assert_case grep -q "Rolled back and verified" "$case_dir/log"
      elif [[ "$mode" == rollbackidentitychanged ]]; then
        assert_case test "$(wc -l < "$case_dir/reloads")" = 1
        assert_case grep -q "rollback could not be fully verified" "$case_dir/log"
        assert_case test -d "$(find "$live/.git" -maxdepth 1 -type d -name 'splitly-release.*' -print -quit)"
      else
        assert_case test ! -e "$case_dir/reloads"
      fi
      if [[ "$mode" == dirty ]]; then assert_case test "$(cat "$live/version.txt")" = modified; fi
      ;;
  esac
  echo "PASS release fixture: $mode"
}

[[ "$(id -u)" != 0 ]] || { echo "Release fixture requires the normal non-root CI runner." >&2; exit 1; }
for mode in success childlistener installfail reloadfail healthfail dirty superseded wrongport wrongname wrongcwd duplicate foreignlistener mixedlistener hiddenlistener missinglistener wronghealth identitychange rollbackidentitychanged; do run_case "$mode"; done

# Gate tests are offline. Even a syntactically valid fingerprint must match
# an independently known key before any ssh-agent / ssh command can run.
cat > "$tmp/bin/ssh-keyscan" <<'SCAN'
#!/usr/bin/env bash
printf 'fixture.example ssh-ed25519 fixture-key\n'
SCAN
cat > "$tmp/bin/ssh-keygen" <<'KEYGEN'
#!/usr/bin/env bash
cat >/dev/null
printf '256 SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB fixture (ED25519)\n'
KEYGEN
cat > "$tmp/bin/ssh" <<'SSH'
#!/usr/bin/env bash
touch "$GATE_SENTINEL"; exit 98
SSH
cat > "$tmp/bin/ssh-agent" <<'AGENT'
#!/usr/bin/env bash
touch "$GATE_SENTINEL"; exit 98
AGENT
chmod +x "$tmp/bin/"*
gate() {
  local label="$1" expected="$2"; shift 2
  if env PATH="$tmp/bin:$PATH" GATE_SENTINEL="$tmp/ssh-attempt" \
      SSH_HOST=fixture.example SSH_USER=astrowala \
      SSH_KEY=$'-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n-----END OPENSSH PRIVATE KEY-----' \
      SSH_HOST_FINGERPRINT=SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA \
      GITHUB_SHA=0000000000000000000000000000000000000000 DEPLOY_PATH=/home/astrowala/expenses-tracker-backend APP_PORT=6900 SSH_PORT=22 PM2_APP_NAME=verified-splitly \
      "$@" bash "$connect" > "$tmp/gate.log" 2>&1; then
    echo "Wrong production gate unexpectedly accepted: $label" >&2; exit 1
  fi
  grep -q "$expected" "$tmp/gate.log"
  [[ ! -e "$tmp/ssh-attempt" ]]
  echo "PASS runner gate: $label"
}
gate "missing PM2 name" "Required production configuration is missing: PM2_APP_NAME" PM2_APP_NAME=
gate "invalid PM2 name" "verified single Splitly process name" PM2_APP_NAME=all
gate "old SSH user" "must be astrowala" SSH_USER=yunush
gate "wrong port" "APP_PORT must be 6900" APP_PORT=6000
gate "old checkout" "DEPLOY_PATH must be /home/astrowala/expenses-tracker-backend" DEPLOY_PATH=/home/yunush/expenses-tracker-backend
gate "invalid fingerprint" "trusted host key's SHA256 fingerprint" SSH_HOST_FINGERPRINT=unverified
gate "wrong host fingerprint" "SSH host key does not match"
