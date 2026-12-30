#!/usr/bin/env bash
# This exact reviewed/tested file is streamed over verified SSH. Runs as the
# existing owner of the checkout and PM2 backend; never sudo or change config.
set -Eeuo pipefail
umask 077
export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=yes'

release_sha="${1:-}"
deploy_path="${2:-}"
app_port="${3:-}"
app_name="${4:-}"
app_id=""
stage=""
previous=""
previous_pid=""
switched=0
reload_attempted=0
preserve_stage=0

log() { printf '[deploy] %s\n' "$*"; }
fail() { log "ERROR: $*" >&2; exit 1; }

[[ "$release_sha" =~ ^[a-f0-9]{40}$ ]] || fail "Expected full tested commit SHA."
[[ "$deploy_path" =~ ^/[A-Za-z0-9_./-]+$ && "$deploy_path" != *"/../"* && "$deploy_path" != */.. && "$app_port" == 6900 ]] || fail "Expected explicit checkout path and Splitly backend port 6900."
[[ "$app_name" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ && "$app_name" != all ]] || fail "Expected the verified exact PM2 app name."
[[ "$(id -u)" != 0 ]] || fail "SSH must log in directly as the non-root backend owner."
[[ -d "$deploy_path/.git" && ! -L "$deploy_path/.git" ]] || fail "Backend checkout is missing or is not a normal git checkout."
cd -- "$deploy_path"
[[ "$(pwd -P)" == "$deploy_path" ]] || fail "Backend checkout path must resolve to itself, not a symlink."
[[ "$(stat -c %u "$deploy_path")" == "$(id -u)" &&
   "$(stat -c %u "$deploy_path/.git")" == "$(id -u)" ]] || fail "SSH user does not own the checkout."
for tool in git node npm pm2 curl ss flock ps readlink tar mktemp; do
  command -v "$tool" >/dev/null || fail "Required server tool unavailable: $tool."
done

# A runner job is serialized, but protect this checkout against another
# cooperative release/manual run even if it was started outside Actions.
exec 9> "$deploy_path/.git/splitly-deploy.lock"
flock -n 9 || fail "Another backend release holds the checkout lock."

# Refuse local source edits/commits. Untracked files are not deleted; Git
# itself aborts if an untracked OR ignored file would be overwritten.
clean_tracked() {
  git diff --quiet -- && git diff --cached --quiet --
}
clean_tracked || fail "Tracked source files are modified. Review them manually; nothing changed."
[[ "$(git symbolic-ref --quiet --short HEAD)" == master ]] || fail "The live checkout must be on master."
case "$(git remote get-url origin)" in
  git@github.com:Yunush1/expenses-tracker-backend.git|git@github.com:Yunush1/expenses-tracker-backend|https://github.com/Yunush1/expenses-tracker-backend.git|https://github.com/Yunush1/expenses-tracker-backend|ssh://git@github.com/Yunush1/expenses-tracker-backend.git) ;;
  *) fail "origin is not the intended backend repository; review its configuration." ;;
esac

# The configured name selects exactly one PM2 slot in this owner's daemon.
# Resolve its numeric ID on every release; IDs and OS PIDs can change after a
# reboot. PM2's machine-readable list includes env fields, so pipe it directly
# through a local parser. The parser emits ONLY the matching numeric ID and PID;
# raw JSON, secrets, other process metadata and parsing errors never reach logs.
target_descriptor() {
  pm2 jlist 9>&- 2>/dev/null |
    node -e '
      const [name, cwd] = process.argv.slice(1);
      let input = "";
      process.stdin.on("data", c => input += c);
      process.stdin.on("end", () => {
        try {
          const apps = JSON.parse(input);
          if (!Array.isArray(apps)) return process.exit(1);
          const matches = apps.filter(app => app?.name === name);
          if (matches.length !== 1) return process.exit(1);
          const app = matches[0];
          if (app.pm2_env?.pm_cwd !== cwd ||
              !Number.isSafeInteger(app.pm_id) || app.pm_id < 0) return process.exit(1);
          const pid = Number.isSafeInteger(app.pid) && app.pid > 0 ? app.pid : 0;
          process.stdout.write(String(app.pm_id) + " " + String(pid));
        } catch { process.exit(1); }
      });' "$app_name" "$deploy_path" 2>/dev/null
}

backend_pid() {
  local descriptor id pid
  descriptor="$(target_descriptor)" || return 1
  read -r id pid <<< "$descriptor"
  [[ "$id" == "$app_id" && "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ "$(readlink -f "/proc/$pid/cwd" 2>/dev/null)" == "$deploy_path" ]] || return 1
  [[ "$(stat -c %u "/proc/$pid" 2>/dev/null)" == "$(id -u)" ]] || return 1
  printf '%s\n' "$pid"
}

reload_target() {
  local descriptor id unused_pid
  descriptor="$(target_descriptor)" || return 1
  read -r id unused_pid <<< "$descriptor"
  [[ "$id" == "$app_id" ]] || return 1
  # An exact ID avoids PM2 matching a different app's namespace/name. Even
  # during rollback, a repurposed/missing slot must fail instead of being reloaded.
  pm2 reload "$app_id" 9>&- >/dev/null 2>&1
}

# The PM2-managed process may be npm, whose child is the actual Node listener.
# Verify *every visible listener* on 6900 belongs to that process tree, not to
# a different process which happens to serve a successful health response.
is_descendant() {
  local pid="$1" ancestor="$2" parent i
  for (( i=0; i<24; i++ )); do
    [[ "$pid" == "$ancestor" ]] && return 0
    parent="$(ps -o ppid= -p "$pid" 2>/dev/null)" || return 1
    parent="${parent//[[:space:]]/}"
    [[ "$parent" =~ ^[1-9][0-9]*$ && "$parent" != "$pid" && "$parent" != 1 ]] || return 1
    pid="$parent"
  done
  return 1
}

healthy() {
  local pid="$1" socket lines listener
  lines="$(ss -H -ltnp "sport = :$app_port" 2>/dev/null)" || return 1
  [[ -n "$lines" ]] || return 1
  while IFS= read -r socket; do
    [[ -n "$socket" ]] || continue
    # Missing process names (wrong OS owner) are a failure, not a pass.
    [[ "$socket" =~ pid=([1-9][0-9]*) ]] || return 1
    # Multiple PIDs can be listed for one listening socket.
    while IFS= read -r listener; do
      is_descendant "${listener#pid=}" "$pid" || return 1
    done < <(grep -oE 'pid=[1-9][0-9]*' <<<"$socket")
  done <<<"$lines"
  # Check the documented success body; do not print response data.
  curl --noproxy '*' --max-time 3 -fsS "http://127.0.0.1:$app_port/" 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{try{const body=JSON.parse(s);process.exit(body?.status==="success"&&body?.message==="Expense Sharing API is running"?0:1)}catch{process.exit(1)}})' 
}

wait_healthy() {
  local old_pid="${1:-}" pid attempt confirmed
  for (( attempt=1; attempt<=30; attempt++ )); do
    if pid="$(backend_pid)" && [[ "$pid" != "$old_pid" ]] && healthy "$pid"; then
      # A brief stable second check protects against a process which starts,
      # answers once and immediately crashes/restarts.
      sleep 2
      if confirmed="$(backend_pid)" && [[ "$confirmed" == "$pid" ]] && healthy "$pid"; then
        log "Backend listener healthy on port $app_port (attempt $attempt)."
        return 0
      fi
    fi
    sleep 2
  done
  return 1
}

previous="$(git rev-parse HEAD)"
descriptor="$(target_descriptor)" || fail "PM2_APP_NAME must match exactly one existing process with this checkout as its configured cwd."
read -r app_id _ <<< "$descriptor"
previous_pid="$(backend_pid)" || fail "The identified PM2 backend is not running as this checkout owner."
healthy "$previous_pid" || fail "The identified PM2 backend does not own the healthy Splitly listener on port 6900. Recover it before automatic releases."
[[ -d node_modules && ! -L node_modules ]] || fail "Expected existing local node_modules for safe dependency rollback."
[[ "$(stat -c %d node_modules)" == "$(stat -c %d .git)" ]] || fail "Dependency and staging directories must be on the same filesystem."

fetch_master() {
  # No forced ref update; even a rewritten upstream fails closed.
  git fetch --quiet --no-tags origin refs/heads/master:refs/remotes/origin/master
}
latest_is_release() {
  [[ "$(git rev-parse refs/remotes/origin/master)" == "$release_sha" ]]
}
fetch_master
if ! latest_is_release; then
  log "This tested commit is superseded by another master revision; no release made."
  exit 0
fi
git merge-base --is-ancestor "$previous" "$release_sha" || fail "Local master is not a fast-forward ancestor of the tested commit."

# Protect the server-held configuration and default runtime uploads even if a
# future release accidentally starts tracking them. No file contents are read.
for revision in "$previous" "$release_sha"; do
  if [[ -n "$(git ls-tree -r --name-only "$revision" -- .env .env.production .env.development .env.local public/blog public/receipts)" ]]; then
    fail "A release tracks a server configuration or upload path; review it manually."
  fi
done

# Restore the previous checkout without hard-resetting or deleting any files
# somebody changed during the release. Detached checkout refuses collisions
# even with ignored files; update-ref compares the expected local branch SHA.
restore_source() {
  local current
  current="$(git rev-parse HEAD)" || return 1
  if [[ "$current" == "$previous" ]]; then return 0; fi
  [[ "$current" == "$release_sha" && "$(git symbolic-ref --quiet --short HEAD)" == master ]] || return 1
  clean_tracked || return 1
  git checkout --quiet --no-overwrite-ignore --detach "$previous" &&
    git update-ref refs/heads/master "$previous" "$release_sha" &&
    git checkout --quiet --no-overwrite-ignore master
}

cleanup() {
  local rc=$? rollback_ok=1 current_pid="" current_head=""
  trap - EXIT HUP INT TERM
  set +e
  if (( rc != 0 && switched )); then
    current_head="$(git rev-parse HEAD 2>/dev/null)"
    if [[ "$current_head" == "$previous" && ! -d "$stage/previous-node_modules" ]] && (( ! reload_attempted )); then
      # A rejected fast-forward (e.g. an untracked-path collision) is typically
      # non-mutating; leave the healthy existing process alone.
      if clean_tracked; then
        log "No live revision or dependency change was applied."
        rm -rf -- "$stage"
        exit "$rc"
      fi
      preserve_stage=1
      log "ERROR: source changed unexpectedly; stage retained at $stage. Manual recovery required." >&2
      exit "$rc"
    fi
    log "Release failed; restoring previous revision and dependencies."
    # Stop if an unexpected local edit would be overwritten. Preserve the stage
    # so the operator can recover without reinstalling or losing the old files.
    restore_source || rollback_ok=0
    if (( rollback_ok )) && [[ -d "$stage/previous-node_modules" ]]; then
      if [[ -e node_modules || -L node_modules ]]; then
        mv -- node_modules "$stage/failed-node_modules" || rollback_ok=0
      fi
      if [[ ! -e node_modules && ! -L node_modules ]]; then
        mv -- "$stage/previous-node_modules" node_modules || rollback_ok=0
      else
        rollback_ok=0
      fi
    fi
    if (( rollback_ok )); then
      current_pid="$(backend_pid 2>/dev/null)" || current_pid=""
      reload_target && wait_healthy "$current_pid" || rollback_ok=0
    fi
    if (( rollback_ok )); then
      log "Rolled back and verified previous backend is healthy."
    else
      preserve_stage=1
      log "ERROR: rollback could not be fully verified. Previous dependency backup (if moved) and release stage retained at $stage. Manual recovery required." >&2
    fi
  fi
  if [[ -n "$stage" ]] && (( ! preserve_stage )); then
    rm -rf -- "$stage"
  fi
  exit "$rc"
}

# Install in an isolated same-filesystem stage before switching any live code.
# Keep dev deps because the existing PM2 definition may still launch
# npm run start (cross-env is currently a dev dependency).
stage="$(mktemp -d "$deploy_path/.git/splitly-release.XXXXXX")"
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
git archive "$release_sha" | tar -xf - -C "$stage"
(
  cd "$stage"
  npm ci --include=dev --no-audit --no-fund 9>&-
)
[[ -d "$stage/node_modules" && ! -L "$stage/node_modules" ]] || fail "Staged dependency install did not produce node_modules."
# Another push may have finished while npm was running. Never roll back a
# newer master for an obsolete queued job.
fetch_master
if ! latest_is_release; then
  log "A newer master arrived during staging; no release made."
  exit 0
fi
[[ "$(git rev-parse HEAD)" == "$previous" && "$(git symbolic-ref --quiet --short HEAD)" == master ]] &&
  clean_tracked || fail "Live source changed during staging; no release made."
[[ "$(backend_pid)" == "$previous_pid" ]] && healthy "$previous_pid" || fail "Existing backend changed or became unhealthy during staging."

# Git fast-forward refuses dirty/untracked collisions (including ignored files).
# Arm rollback immediately before the first mutation so failures from merge,
# dependency move, reload or health all follow the same guarded recovery.
switched=1
git merge --quiet --ff-only --no-overwrite-ignore "$release_sha"
[[ "$(git rev-parse HEAD)" == "$release_sha" ]] || fail "Checkout does not match tested commit."
mv -- node_modules "$stage/previous-node_modules"
mv -- "$stage/node_modules" node_modules

# Preserve exactly the existing backend PM2 definition (which may be npm or
# direct node); never restart another name or update its environment from SSH.
[[ "$(backend_pid)" == "$previous_pid" ]] && healthy "$previous_pid" || fail "The identified live process changed before reload."
reload_attempted=1
reload_target || fail "The verified PM2 slot could not be safely reloaded."
wait_healthy "$previous_pid" || fail "New backend did not reach stable health on port 6900."
[[ "$(git rev-parse HEAD)" == "$release_sha" ]] || fail "Checkout changed during release."
log "Released tested master $release_sha; backend verified healthy."
