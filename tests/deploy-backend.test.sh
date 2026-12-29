#!/usr/bin/env bash
# All git repos, PM2 processes, dependencies and health replies are isolated
# fixtures. No network or production access; the real release script is called.
set -euo pipefail
script="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/scripts/deploy-backend.sh"
connect="$(dirname "$script")/connect-backend.sh"
tmp="$(mktemp -d)"
real_git="$(command -v git)"
cleanup() {
  for file in "$tmp"/*/pid; do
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
NPM
cat > "$tmp/bin/pm2" <<'PM2'
#!/usr/bin/env bash
set -e
[[ "$2" == backend ]] || exit 43
if [[ "$1" == pid ]]; then
  cat "$CASE_DIR/pid"
elif [[ "$1" == reload ]]; then
  printf 'reload backend\n' >> "$CASE_DIR/reloads"
  if [[ "$MODE" == reloadfail && ! -e "$CASE_DIR/reload-failed" ]]; then
    touch "$CASE_DIR/reload-failed"
    exit 44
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
[[ "$*" == *"sport = :6000"* ]] || exit 47
printf 'LISTEN 0 511 *:6000 *:* users:(("node",pid=%s,fd=1))\n' "$(cat "$CASE_DIR/pid")"
SS
cat > "$tmp/bin/curl" <<'CURL'
#!/usr/bin/env bash
[[ "$*" == *http://127.0.0.1:6000/* ]] || exit 48
if [[ "$MODE" == healthfail && "$(cat "$LIVE/version.txt")" == new ]]; then exit 49; fi
printf '{"status":"success"}\n'
CURL
cat > "$tmp/bin/sleep" <<'SLEEP'
#!/usr/bin/env bash
# Release poll delays need not take another minute in an isolated fake server.
exit 0
SLEEP
chmod +x "$tmp/bin/"*

run_case() {
  local mode="$1" case_dir="$tmp/$1" live seed old target rc=0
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
  (cd "$live"; exec /bin/sleep 600) >/dev/null 2>&1 &
  printf '%s\n' "$!" > "$case_dir/pid"
  for i in {1..20}; do
    [[ "$(readlink -f "/proc/$(cat "$case_dir/pid")/cwd" 2>/dev/null)" == "$live" ]] && break
    /bin/sleep 0.05
  done
  if env PATH="$tmp/bin:$PATH" REAL_GIT="$real_git" LIVE="$live" CASE_DIR="$case_dir" MODE="$mode" \
      bash "$script" "$target" "$live" 6000 > "$case_dir/log" 2>&1; then rc=0; else rc=$?; fi
  assert_case() { if ! "$@"; then cat "$case_dir/log" >&2; return 1; fi; }
  assert_case test "$(cat "$live/.env.production")" = fixture-secret
  assert_case test "$(cat "$live/public/blog/cover.jpg")" = fixture-image
  assert_case test "$("$real_git" -C "$live" symbolic-ref --short HEAD)" = master
  case "$mode" in
    success)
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
      else
        assert_case test ! -e "$case_dir/reloads"
      fi
      if [[ "$mode" == dirty ]]; then assert_case test "$(cat "$live/version.txt")" = modified; fi
      ;;
  esac
  echo "PASS release fixture: $mode"
}

[[ "$(id -u)" != 0 ]] || { echo "Release fixture requires the normal non-root CI runner." >&2; exit 1; }
for mode in success installfail reloadfail healthfail dirty superseded; do run_case "$mode"; done

# A malformed fingerprint must fail before invoking any SSH/network command.
if env SSH_HOST=fixture.example SSH_USER=fixture SSH_KEY='fixture-only' SSH_HOST_FINGERPRINT='unverified' \
  GITHUB_SHA=0000000000000000000000000000000000000000 DEPLOY_PATH=/fixture APP_PORT=6000 SSH_PORT=22 \
  bash "$connect" > "$tmp/gate.log" 2>&1; then
  echo "Invalid host fingerprint unexpectedly accepted" >&2; exit 1
fi
grep -q "trusted host key's SHA256 fingerprint" "$tmp/gate.log"
echo "PASS invalid host fingerprint refused before SSH"
