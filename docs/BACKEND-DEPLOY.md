# Backend production deployment

CI tests all PRs and master/main pushes. A successful master push deploys the exact tested commit only when the repository variable **BACKEND_AUTO_DEPLOY** is explicitly set to `true`. Until then the deploy job is skipped. A workflow dispatch on master can run the same tests and release after initial configuration. Do not merge the old CI workflow while setting up access.

## One-time configuration in GitHub

Set **Settings → Environments → production** and its secrets (or repository Actions secrets if already used). Never paste credentials into chats, issues, commits, or workflow logs.

| Secret | Meaning |
| --- | --- |
| `SSH_HOST` | Single trusted VPS hostname/IP |
| `SSH_USER` | Existing non-root account `astrowala` owning the Splitly backend checkout and PM2 daemon |
| `SSH_KEY` | Existing authorized deployment private key; full file including newlines |
| `SSH_PASSPHRASE` | Existing key passphrase if needed |
| `SSH_HOST_FINGERPRINT` | Trusted server SSH host public-key fingerprint in `SHA256:...` form |

Obtain the fingerprint **from an already trusted server console (e.g. provider console)** by running:

```bash
ssh-keygen -E sha256 -lf /etc/ssh/ssh_host_ed25519_key.pub
```

Use the fingerprint displayed for the server's actual host key. The workflow checks a network-observed public key against this independent trusted value and refuses mismatches. Never accept a new fingerprint from an unverified network scan merely to make a failing release work. Key rotation requires independent re-verification.

Actions variables (non-secret):

- `DEPLOY_PATH`: defaults to `/home/astrowala/expenses-tracker-backend`; stale values are rejected.
- `SSH_PORT`: defaults to `22`.
- `APP_PORT`: defaults to **6900**; other values are rejected. The listener on port 6000 is an unrelated service on the migrated host.
- `PM2_APP_NAME`: the exact verified existing Splitly PM2 process name below. Required, **no default**. Do not guess from names such as `backend` or `astrowala-api`.
- `BACKEND_AUTO_DEPLOY`: repository-level variable. Set it to `true` **only after** the above configuration, owner/PM2 checks and host pin are confirmed. Unset/false disables releases without disabling tests.

The previous release job's credential presence check passed, but the SSH authentication handshake failed. The presence of a secret is not proof the key is authorized for the specified user. Have the owner verify the existing SSH user/key through a trusted administrative session. The workflow does not create keys, add authorized keys, enable root login, loosen SSH configuration or sudo into an unrelated account.

## Remote prerequisites

The existing `astrowala` user must own the normal git checkout `/home/astrowala/expenses-tracker-backend` on local branch `master`, its `.git` directory, and the existing Splitly PM2 process. Its normal GitHub origin must be the backend repo, accessible noninteractively using the server's existing authorization and trusted GitHub known_hosts. Do not embed repository tokens in remote URLs. The direct app listener must be port 6900, which is the Nginx upstream for api.splitly.shop. Do not alter the unrelated port 6000 listener. Node, npm, PM2, Bash, Git, curl, ss, flock, ps, readlink, stat, tar and mktemp must be available to that account.

Before enabling auto-deploy, verify the chosen app **from the trusted server console while logged in as `astrowala`**:

```bash
id -un
pm2 list
ss -H -ltnp 'sport = :6900'
curl --noproxy '*' -fsS http://127.0.0.1:6900/
```

From `pm2 list`, obtain the exact candidate name and PM2 process ID. Use `pm2 pid '<candidate-name>'` to obtain its current OS PID, confirm `readlink -f /proc/<OS-PID>/cwd` equals `/home/astrowala/expenses-tracker-backend`, and compare its process tree (e.g. `pstree -p <OS-PID>`) with the listener PID(s) returned by `ss`. The app can be a Node child of npm. The root `/` health reply must report `status: success` and `message: Expense Sharing API is running`; `/health` is not an app health route. Confirm there is exactly one PM2 slot with that name, then set `PM2_APP_NAME`. Do not share raw `pm2 jlist`/environment output, secret files or credentials. If the PID ancestry, name, or cwd differs, stop and resolve the mapping first.

The release does not change the PM2 process definition or environment; if the existing process runs `npm run start`, cross-env is still required, so staged dependencies explicitly include dev dependencies. The configured exact name resolves to one numeric PM2 ID inside the current release. Reload uses only that ID, after rechecking its name/cwd mapping. IDs and OS PIDs can change after a reboot, so neither is a persistent Actions variable. Rollback checks the same mapping before reloading; if a slot was repurposed, it refuses. The process is never re-created or saved globally. On a fork-mode single instance, expect a brief restart rather than guaranteed zero downtime.

Server .env.production and other environment files, logs and uploads stay in their normal locations. No credentials are copied to CI and no environment file is read or source-controlled by the deploy script. Do not move blog uploads into a transient release directory. Tracked source modifications, a divergent local branch, an unhealthy/mismatched current process, missing dependencies or an untracked/ignored path collision block deployment rather than deleting data.

## Failure and rollback behavior

- Dependencies for the tested commit install in an isolated stage under the checkout's .git directory before any live mutation. Install failure leaves the running process/revision untouched.
- The script fast-forwards clean local master to the exact still-current remote master SHA, retains the original node_modules directory, then reloads only the verified Splitly PM2 slot.
- It requires a new managed OS PID and verifies stable root-route JSON success from port 6900, with every visible listener belonging to the verified backend process tree.
- A failed switch, dependency move, reload or health check restores the previous commit without forcing away dirty/untracked/ignored files, moves the original dependencies back, reloads the previous PM2 process, and verifies health. Failure still reports failed CI, even after rollback.
- If safe rollback cannot finish (including conflicting operator edits), the stage/previous dependency backup is retained, the job errors, and human recovery is required. Review the printed staging location and current checkout/process before making changes. A SIGKILL or machine power loss can always interrupt a release; check on-host state before retrying.
- Deploy jobs serialize without cancelling an active release; a same-host lock guards cooperative manual releases too. Obsolete tested SHA jobs exit without touching production.

Do not test automatic releases on actual user expense data. The test job runs the normal unit suite, server smoke boot against its isolated Mongo service, and local shell fixtures that simulate install/reload/health failures, dirty and stale revisions, mismatched PM2 metadata and listeners, and old-port/host-fingerprint gates.
