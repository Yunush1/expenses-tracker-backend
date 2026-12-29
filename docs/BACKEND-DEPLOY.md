# Backend production deployment

CI tests all PRs and master/main pushes. A successful master push deploys the exact tested commit only when the repository variable **BACKEND_AUTO_DEPLOY** is explicitly set to `true`. Until then the deploy job is skipped. A workflow dispatch on master can run the same tests and release after initial configuration. Do not merge the old CI workflow while setting up access.

## One-time configuration in GitHub

Set **Settings → Environments → production** and its secrets (or repository Actions secrets if already used). Never paste credentials into chats, issues, commits, or workflow logs.

| Secret | Meaning |
| --- | --- |
| `SSH_HOST` | Single trusted VPS hostname/IP |
| `SSH_USER` | Existing non-root account owning the backend checkout and PM2 daemon, normally `yunush` |
| `SSH_KEY` | Existing authorized deployment private key; full file including newlines |
| `SSH_PASSPHRASE` | Existing key passphrase if needed |
| `SSH_HOST_FINGERPRINT` | Trusted server SSH host public-key fingerprint in `SHA256:...` form |

Obtain the fingerprint **from an already trusted server console (e.g. provider console)** by running:

```bash
ssh-keygen -E sha256 -lf /etc/ssh/ssh_host_ed25519_key.pub
```

Use the fingerprint displayed for the server's actual host key. The workflow checks a network-observed public key against this independent trusted value and refuses mismatches. Never accept a new fingerprint from an unverified network scan merely to make a failing release work. Key rotation requires independent re-verification.

Actions variables (non-secret):

- `DEPLOY_PATH`: defaults to `/home/yunush/expenses-tracker-backend`.
- `SSH_PORT`: defaults to `22`.
- `APP_PORT`: defaults to **6000**; any other value is rejected, since the backend production listener is on port 6000.
- `BACKEND_AUTO_DEPLOY`: repository-level variable. Set it to `true` **only after** the above configuration, owner/PM2 checks and host pin are confirmed. Unset/false disables releases without disabling tests.

The previous release job's credential presence check passed, but the SSH authentication handshake failed. The presence of a secret is not proof the key is authorized for the specified user. Have the owner verify the existing SSH user/key through a trusted administrative session. The workflow does not create keys, add authorized keys, enable root login, loosen SSH configuration or sudo into an unrelated account.

## Remote prerequisites

The existing non-root user must own the normal git checkout on local branch `master`, its .git directory and the PM2 process named `backend`. Its normal GitHub origin must be the backend repo, accessible noninteractively using the server's existing authorization and trusted GitHub known_hosts. Do not embed repository tokens in remote URLs. The direct app listener must be port 6000. Node, npm, PM2, Bash, Git, curl, ss, flock, ps, readlink, tar and mktemp must be available to that account.

The release does not change the PM2 process definition or environment; if the existing process runs `npm run start`, cross-env is still required, so staged dependencies explicitly include dev dependencies. The process is reloaded by exact name, not re-created or saved globally. On a fork-mode single instance, expect a brief restart rather than guaranteed zero downtime.

Server .env.production and other environment files, logs and uploads stay in their normal locations. No credentials are copied to CI and no environment file is read or source-controlled by the deploy script. Do not move blog uploads into a transient release directory. Tracked source modifications, a divergent local branch, an unhealthy/mismatched current process, missing dependencies or an untracked/ignored path collision block deployment rather than deleting data.

## Failure and rollback behavior

- Dependencies for the tested commit install in an isolated stage under the checkout's .git directory before any live mutation. Install failure leaves the running process/revision untouched.
- The script fast-forwards clean local master to the exact still-current remote master SHA, retains the original node_modules directory, then reloads only PM2 backend.
- It requires a different PM2 PID and verifies stable JSON success from port 6000, with the listener belonging to the backend process tree.
- A failed switch, dependency move, reload or health check restores the previous commit without forcing away dirty/untracked/ignored files, moves the original dependencies back, reloads the previous PM2 process, and verifies health. Failure still reports failed CI, even after rollback.
- If safe rollback cannot finish (including conflicting operator edits), the stage/previous dependency backup is retained, the job errors, and human recovery is required. Review the printed staging location and current checkout/process before making changes. A SIGKILL or machine power loss can always interrupt a release; check on-host state before retrying.
- Deploy jobs serialize without cancelling an active release; a same-host lock guards cooperative manual releases too. Obsolete tested SHA jobs exit without touching production.

Do not test automatic releases on actual user expense data. The test job runs the normal unit suite, server smoke boot against its isolated Mongo service, and local shell fixtures that simulate stage/install/reload/health failures.
