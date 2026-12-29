# Setup Guide: Zero-Downtime Blue-Green Delivery Platform

This guide builds the whole platform from two empty Ubuntu servers. Each step says **what** to do, **why** it is needed and **how to check** it. It replaces the original plan, which skipped several required steps and had bugs in its server scripts.

**Contents**

1. [What the original plan missed or got wrong](#1-what-the-original-plan-missed-or-got-wrong)
2. [How the pieces fit together](#2-how-the-pieces-fit-together)
3. [Why Jenkins uses SSH to reach its own machine](#3-why-jenkins-uses-ssh-to-reach-its-own-machine)
4. [Server 1: Jenkins and the build agent](#4-server-1-jenkins-and-the-build-agent)
5. [Give Jenkins access to the GitHub repo](#5-give-jenkins-access-to-the-github-repo)
6. [Give Jenkins and Server 2 access to GHCR](#6-give-jenkins-and-server-2-access-to-ghcr)
7. [Server 2: the app server](#7-server-2-the-app-server)
8. [Create the pipeline job and webhook](#8-create-the-pipeline-job-and-webhook)
9. [The Jenkinsfile, and what changed from the plan](#9-the-jenkinsfile-and-what-changed-from-the-plan)
10. [Proof tests](#10-proof-tests)
11. [Already have it running? Apply only this](#11-already-have-it-running-apply-only-this)
12. [What you can honestly claim on a CV](#12-what-you-can-honestly-claim-on-a-cv)

**Values to replace**

| Placeholder | Meaning |
|---|---|
| `CI_IP` | IP address of Server 1, as Server 2 sees it |
| `APP_IP` | IP address of Server 2 (`APP_HOST` in the Jenkinsfile) |
| `ADMIN_IP` | IP address of the computer you administer the servers from |
| `muhammadnoor2005` | Your GitHub user name, in lower case |

> "Server 1" is always the CI server and "Server 2" is always the app server. The machines' own hostnames may differ, so check which one you are on before running a command.

---

## 1. What the original plan missed or got wrong

### Missing steps

| Missing from the plan | What happens without it | Fixed in |
|---|---|---|
| Installing Java and Jenkins | Nothing to run. The agent user needs Java too | [4.1](#41-install-java-and-jenkins) |
| Installing Node.js on Server 1 | The Test stage fails with `npm: not found` | [4.2](#42-install-the-build-tools) |
| Installing `passt` | `buildah` fails with `could not find pasta` | [4.2](#42-install-the-build-tools) |
| Telling Jenkins how to read the GitHub repo | Checkout fails if the repo is private, and no job exists at all | [5](#5-give-jenkins-access-to-the-github-repo), [8](#8-create-the-pipeline-job-and-webhook) |
| Creating the GHCR token and the `ghcr-pat` credential | The push stage fails | [6](#6-give-jenkins-and-server-2-access-to-ghcr) |
| Letting Server 2 pull from GHCR | `docker pull` is denied, because new packages are private | [6.3](#63-let-server-2-pull-the-image) |
| Creating the **deploy** SSH key | The deploy stage cannot log in to Server 2 | [7.2](#72-create-the-deploy-user-and-its-ssh-key) |
| Installing Docker and Nginx on Server 2 | Nothing to deploy to | [7.1](#71-install-docker-and-nginx) |
| Creating the Compose file, database and `/opt/app/.env` | Nothing to run, or the app never becomes healthy | [7.3](#73-create-the-compose-file-settings-and-database) |
| Creating the first `active-upstream.conf` link | `nginx -t` fails because the included file does not exist | [7.4](#74-configure-nginx) |
| Making the deploy script executable | `Permission denied` | [7.5](#75-install-the-two-scripts) |
| The webhook, and how GitHub reaches a private IP | Pushes do not start builds | [8.2](#82-add-the-webhook) |

### Mistakes

| Mistake in the plan | Effect | Fix |
|---|---|---|
| `switch-upstream.sh` moves the link **before** testing Nginx, and never moves it back | After one failed switch, the link names the wrong colour. The next deploy then deletes the container that is serving users | The new script restores the old link |
| The deploy script never checks Nginx after switching | "Verified rollback" was only a check before the switch | The new script asks Nginx which slot is live, and goes back if it is wrong |
| `docker rm -f` on the old slot | Kills the app at once, so its graceful shutdown never runs | `docker stop -t 20` |
| Trivy is given an `oci-archive` file | Trivy cannot open it | `docker-archive` |
| `sshagent` is used, but its plugin is never mentioned | `No such DSL method 'sshagent'` | `withCredentials` with `sshUserPrivateKey` |
| `GIT_SHA` is not passed to the image build | `/version` reports `unknown` | `--build-arg GIT_SHA=...` |
| "Break `/health`" as the rollback test | The unit tests catch it first, so the deploy stage never runs | A different break, in [10.2](#102-automatic-rollback) |
| "Dummy AWS key" as the Gitleaks test | Gitleaks ignores AWS's well-known example key | A random one, in [10.3](#103-security-gates) |

I tested the first mistake by running both versions of the scripts against a real Nginx. Nginx was given a broken config during one deploy, then repaired, and the next deploy ran under load:

| | Plan's scripts | Scripts in this guide |
|---|---|---|
| After the failed switch | Link says blue, Nginx still serves green | Link and Nginx both say green |
| Next deploy | Deleted the live container: **1,996 requests failed with `502`** | Deployed to blue as normal |

---

## 2. How the pieces fit together

```mermaid
flowchart TB
    Dev[Developer] -->|git push| GH[GitHub repo]
    GH -->|webhook| JC

    subgraph S1[Server 1: CI]
        JC[Jenkins controller<br/>user: jenkins<br/>0 executors]
        AG[Build agent<br/>user: jenkins-agent]
        JC -->|SSH to 127.0.0.1| AG
    end

    AG -->|clone| GH
    AG -->|push image| REG[(GHCR)]
    AG -->|SSH as deploy| DS

    subgraph S2[Server 2: app]
        DS[deploy script] --> NG[Nginx :80]
        NG --> B[blue :3001]
        NG -.-> G[green :3002]
        B --> DB[(PostgreSQL)]
        G --> DB
    end

    REG -->|pull image| DS
```

There are five separate logins. Most of the confusion in this project comes from mixing them up:

| # | Who connects | To what | Secret used | Where the secret lives |
|---|---|---|---|---|
| 1 | Jenkins controller | `jenkins-agent` on Server 1 | Agent SSH key | Jenkins credential `local-agent-ssh` |
| 2 | Jenkins | GitHub repo | None if public, read-only token if private | Jenkins credential `github-repo` |
| 3 | Build agent | GHCR (push) | Token with `write:packages` | Jenkins credential `ghcr-pat` |
| 4 | Build agent | `deploy` on Server 2 | Deploy SSH key | Jenkins credential `app-server-deploy-ssh` |
| 5 | Server 2 | GHCR (pull) | Token with `read:packages` | `deploy` user's Docker config |

For an SSH key, the **private** half goes to whoever connects, and the **public** half goes to the account being logged in to.

---

## 3. Why Jenkins uses SSH to reach its own machine

The purpose is to run builds as a **different Linux user**, not to reach another machine.

**The problem.** Jenkins runs as the user `jenkins`. That user can read `/var/lib/jenkins`, which holds every stored credential and the keys that decrypt them. A pipeline runs whatever is in the repo: the Jenkinsfile, `npm` install scripts, test code. If builds ran as `jenkins`, one bad npm package could read every secret Jenkins has.

**The solution.** Builds run as `jenkins-agent`, which has no permission to read `/var/lib/jenkins`. Setting the controller to 0 executors makes sure no build can run as `jenkins` by accident.

**Why SSH.** The controller needs some way to start a process as another user. SSH does that without giving `jenkins` any `sudo` rights, and Jenkins already supports it. When you later move the agent to its own server, you only change the host address.

What happens when the agent starts:

1. The controller connects to `127.0.0.1` with SSH and logs in as `jenkins-agent`.
2. It copies a small program, `remoting.jar`, into the agent's folder and starts it with Java. This is why the agent user needs Java.
3. The controller sends build steps over that connection, and they run as `jenkins-agent`.

**What this does not protect.** A pipeline can still use any credential the job is allowed to use. Both users also share one kernel, so a kernel exploit would break the separation. A separate agent machine is stronger.

---

## 4. Server 1: Jenkins and the build agent

### 4.1 Install Java and Jenkins

```bash
sudo apt update
sudo apt install -y fontconfig openjdk-21-jre openssh-server wget curl git jq
java -version

sudo install -d -m 755 /etc/apt/keyrings
sudo wget -O /etc/apt/keyrings/jenkins-keyring.asc \
  https://pkg.jenkins.io/debian-stable/jenkins.io-2026.key
echo "deb [signed-by=/etc/apt/keyrings/jenkins-keyring.asc] https://pkg.jenkins.io/debian-stable binary/" \
  | sudo tee /etc/apt/sources.list.d/jenkins.list > /dev/null
sudo apt update
sudo apt install -y jenkins
sudo systemctl enable --now jenkins
```

**Why:** install Java first, because Jenkins cannot start without it. The controller and the agent use the same system-wide Java, so their versions always match.

Open `http://CI_IP:8080` and unlock it with the password from this command. Choose **Install suggested plugins**, then create your admin user:

```bash
sudo cat /var/lib/jenkins/secrets/initialAdminPassword
```

Under **Manage Jenkins → Plugins → Installed plugins**, check that these are present:

| Plugin | Needed for |
|---|---|
| Pipeline | Running the Jenkinsfile |
| Git | `checkout scm` |
| GitHub | Receiving the webhook |
| Credentials Binding | `withCredentials` |
| SSH Build Agents | Starting the agent over SSH |
| Timestamper | `timestamps()` |

### 4.2 Install the build tools

The pipeline runs these commands **directly on Server 1**, so they must be installed there. Having Node inside the Docker image does not help the Test stage, because that stage runs before the image is built.

**Node.js 22**, for `npm ci` and `npm test`:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh
sudo -E bash /tmp/nodesource_setup.sh
sudo apt install -y nodejs
```

Use the same major version as the `FROM node:22...` line in the Dockerfile, so tests run on what you ship. Do not install Node with `nvm`: it installs into one user's home folder, where `jenkins-agent` cannot use it. Python is only needed if the app is written in Python, and this one is not.

**Buildah**, to build images without a Docker daemon:

```bash
sudo apt install -y buildah uidmap passt slirp4netns fuse-overlayfs
```

`passt` provides `pasta`, which newer Buildah versions use to give build steps network access. `uidmap` lets a normal user build images without root.

**Trivy**, to scan the image:

```bash
sudo apt install -y gnupg
wget -qO - https://aquasecurity.github.io/trivy-repo/deb/public.key \
  | gpg --dearmor | sudo tee /usr/share/keyrings/trivy.gpg > /dev/null
echo "deb [signed-by=/usr/share/keyrings/trivy.gpg] https://aquasecurity.github.io/trivy-repo/deb generic main" \
  | sudo tee /etc/apt/sources.list.d/trivy.list
sudo apt update && sudo apt install -y trivy
```

**Gitleaks**, to scan for secrets. The checksum line confirms the download is genuine:

```bash
cd "$(mktemp -d)"
V=8.30.1
BASE=https://github.com/gitleaks/gitleaks/releases/download/v$V
curl -fsSLO $BASE/gitleaks_${V}_linux_x64.tar.gz
curl -fsSLO $BASE/gitleaks_${V}_checksums.txt
sha256sum --check --ignore-missing gitleaks_${V}_checksums.txt
tar xzf gitleaks_${V}_linux_x64.tar.gz gitleaks
sudo install -m 755 gitleaks /usr/local/bin/gitleaks
```

### 4.3 Create the build user

```bash
sudo useradd -m -s /bin/bash jenkins-agent
grep jenkins-agent /etc/subuid /etc/subgid     # one line from each file
```

**Why:** this is the low-privilege user from [section 3](#3-why-jenkins-uses-ssh-to-reach-its-own-machine). It gets no `sudo` rights and is not in the `docker` group. The `subuid` and `subgid` lines are what Buildah uses to work without root. If they are missing, add them:

```bash
sudo usermod --add-subuids 200000-265535 --add-subgids 200000-265535 jenkins-agent
```

**Check** that every tool works *as that user*, since that is how the pipeline runs them:

```bash
sudo -iu jenkins-agent bash -c 'java -version; node -v; npm -v; buildah --version; trivy --version; gitleaks version; git --version'
sudo -iu jenkins-agent test -r /var/lib/jenkins/secrets && echo "BAD: can read secrets" || echo "good: no access"
```

### 4.4 Create the agent SSH key

Which user you generate a key as does not matter. What matters is where each half ends up. Run this as your own admin user:

```bash
cd "$(mktemp -d)"
ssh-keygen -t ed25519 -N "" -C "jenkins-controller-to-agent" -f agent_key

# Public half: into the account being logged in to
sudo install -d -m 700 -o jenkins-agent -g jenkins-agent /home/jenkins-agent/.ssh
echo "from=\"127.0.0.1,::1\" $(cat agent_key.pub)" \
  | sudo tee /home/jenkins-agent/.ssh/authorized_keys > /dev/null
sudo chown jenkins-agent:jenkins-agent /home/jenkins-agent/.ssh/authorized_keys
sudo chmod 600 /home/jenkins-agent/.ssh/authorized_keys

# Test it. Type "yes" when asked about the host key
ssh -i agent_key -o IdentitiesOnly=yes jenkins-agent@127.0.0.1 'id; java -version'
```

**Why:**
- `from="127.0.0.1,::1"` means the key only works from this machine, even if it leaks.
- The `700` and `600` permissions are required. SSH ignores the key if other users can write to those files.

Keep this terminal open for the next step.

### 4.5 Connect the agent in Jenkins

**1. Store the private half.** Go to **Manage Jenkins → Credentials → System → Global credentials → Add Credentials**:

| Field | Value |
|---|---|
| Kind | SSH Username with private key |
| ID | `local-agent-ssh` |
| Username | `jenkins-agent` |
| Private Key | Enter directly. Paste all of `cat agent_key`, including the first and last lines |

**2. Get the machine's host key**, so Jenkins can verify what it is connecting to:

```bash
cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub
```

**3. Add the node.** Go to **Manage Jenkins → Nodes → New Node** and choose Permanent Agent:

| Field | Value |
|---|---|
| Name | `local-build-agent` |
| Number of executors | `1` |
| Remote root directory | `/home/jenkins-agent/jenkins` |
| Labels | `linux-build` (must match the Jenkinsfile) |
| Usage | Only build jobs with label expressions matching this node |
| Launch method | Launch agents via SSH |
| Host | `127.0.0.1` |
| Credentials | `local-agent-ssh` |
| Host Key Verification Strategy | Manually provided key. Paste the line from step 2 |

**4. Turn off builds on the controller.** Go to **Manage Jenkins → Nodes → Built-In Node → Configure** and set **Number of executors** to `0`.

**5. Delete the key file.** Jenkins now has its own encrypted copy:

```bash
shred -u agent_key && rm agent_key.pub
```

**Check:** `local-build-agent` shows as online, and the built-in node has no executors.

---

## 5. Give Jenkins access to the GitHub repo

Jenkins needs to **read** the repo to get the Jenkinsfile and the code. It never needs to write.

**If the repo is public:** no credential is needed. Leave Credentials as "none" when you create the job.

**If the repo is private:** create a token that can read only this repo.

1. On GitHub, go to **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Set an expiry date. Under **Repository access**, choose **Only select repositories** and pick this repo.
3. Under **Permissions → Repository permissions**, set **Contents** to **Read-only**.
4. In Jenkins, add a credential:

| Field | Value |
|---|---|
| Kind | Username with password |
| ID | `github-repo` |
| Username | Your GitHub user name |
| Password | The token |

**Check from Server 1.** For a private repo, enter your user name and the token when asked:

```bash
git ls-remote https://github.com/muhammadnoor2005/jenkins-practice.git
```

---

## 6. Give Jenkins and Server 2 access to GHCR

GHCR is GitHub's container registry. It is separate from the repo and needs its own tokens. It accepts only **classic** tokens, so the fine-grained token from section 5 does not work here.

Use two tokens, so a break-in on Server 2 cannot be used to push a bad image.

### 6.1 Create the push token

1. Open <https://github.com/settings/tokens/new?scopes=write:packages>.
2. Check that only `write:packages` and `read:packages` are ticked, and **not** `repo`. This link avoids `repo`, which GitHub's page otherwise adds and which grants access to all your repos.
3. Set an expiry date, generate the token and copy it.

### 6.2 Store it in Jenkins

| Field | Value |
|---|---|
| Kind | Username with password |
| ID | `ghcr-pat` (must match the Jenkinsfile) |
| Username | Your GitHub user name |
| Password | The push token |

**Check from Server 1:**

```bash
sudo -iu jenkins-agent buildah login -u muhammadnoor2005 ghcr.io     # paste the token when asked
sudo -iu jenkins-agent buildah logout ghcr.io
```

### 6.3 Let Server 2 pull the image

The first push creates the package as **private**. Choose one:

- **Make it public.** After the first push, open the package on GitHub, then **Package settings → Change visibility**. Server 2 then needs no token. Nothing secret is in the image, so this is fine for a portfolio project.
- **Keep it private.** Create a second classic token with only `read:packages`. After [7.2](#72-create-the-deploy-user-and-its-ssh-key), run this on Server 2:

  ```bash
  sudo -iu deploy docker login ghcr.io -u muhammadnoor2005
  ```

  Docker stores this token unencrypted in `/home/deploy/.docker/config.json`, which is why it should be read-only.

---

## 7. Server 2: the app server

### 7.1 Install Docker and Nginx

```bash
sudo apt update && sudo apt install -y ca-certificates curl nginx
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
sudo tee /etc/apt/sources.list.d/docker.sources > /dev/null <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
docker compose version
```

### 7.2 Create the deploy user and its SSH key

This is a **different key** from the agent key in 4.4. This one lets the build agent log in to Server 2.

**On Server 2**, create the user:

```bash
sudo useradd -m -s /bin/bash deploy
sudo usermod -aG docker deploy
sudo install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
```

**On Server 1**, create the key as your own user:

```bash
cd "$(mktemp -d)"
ssh-keygen -t ed25519 -N "" -C "jenkins-deploy" -f deploy_key
cat deploy_key.pub
```

**On Server 2**, install the public half. Replace the last part with the line you just printed:

```bash
echo 'from="CI_IP",restrict ssh-ed25519 AAAA...your-key... jenkins-deploy' \
  | sudo tee /home/deploy/.ssh/authorized_keys > /dev/null
sudo chown deploy:deploy /home/deploy/.ssh/authorized_keys
sudo chmod 600 /home/deploy/.ssh/authorized_keys
```

**Why:** `from="CI_IP"` accepts the key only from the CI server. `restrict` blocks terminals and tunnels, but still lets the pipeline run its command.

**On Server 1**, test the login:

```bash
ssh -i deploy_key -o IdentitiesOnly=yes deploy@APP_IP whoami      # prints: deploy
```

**In Jenkins**, store the private half, then run `shred -u deploy_key`:

| Field | Value |
|---|---|
| Kind | SSH Username with private key |
| ID | `app-server-deploy-ssh` (must match the Jenkinsfile) |
| Username | `deploy` |
| Private Key | All of `cat deploy_key` |

You do not copy this key into `jenkins-agent`'s home folder. During the deploy stage, Jenkins writes it to a temporary file for the agent and deletes it afterwards.

> **Security note.** Membership in the `docker` group is equal to root, because `deploy` could start a container that mounts the whole disk. The `sudo` rule in 7.5 is narrow, but it does not change this. Rootless Podman would remove the problem. See [section 12](#12-what-you-can-honestly-claim-on-a-cv).

### 7.3 Create the Compose file, settings and database

On the app server, **Docker Compose** describes the three containers: `db`, `app-blue` and `app-green`. It also creates the `app-internal` network and the database volume, so you do not create them by hand.

This repo has two Compose files. Do not mix them up:

| File | Used on | What it does |
|---|---|---|
| `docker-compose.yml` | Your own computer | Builds the image and runs both slots at once |
| `deploy/compose.prod.yml` | The app server | Pulls the image from GHCR. The deploy script updates one slot at a time |

Copy `deploy/compose.prod.yml` to the app server and save it as `/opt/app/compose.yml`:

```yaml
# App server stack. Install as /opt/app/compose.yml
# The deploy script sets IMAGE_REF and recreates only the idle slot.
name: app

x-slot: &slot
  image: ${IMAGE_REF:-not-set}
  env_file: /opt/app/.env
  restart: unless-stopped
  stop_grace_period: 20s
  networks: [app-internal]

services:
  db:
    image: postgres:19.0-alpine3.25
    container_name: db
    restart: unless-stopped
    env_file: /opt/app/db.env
    volumes:
      - pgdata:/var/lib/postgresql
    networks: [app-internal]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U app -d app"]
      interval: 3s
      timeout: 3s
      retries: 20

  app-blue:
    <<: *slot
    container_name: app-blue
    environment:
      SLOT_COLOR: blue
    ports:
      - "127.0.0.1:3001:3000"

  app-green:
    <<: *slot
    container_name: app-green
    environment:
      SLOT_COLOR: green
    ports:
      - "127.0.0.1:3002:3000"

volumes:
  pgdata:
    name: ${PGDATA_VOLUME:-pgdata}

networks:
  app-internal:
    name: app-internal
```

Then create the two settings files and start the database:

```bash
sudo install -d -m 755 /opt/app
sudo chown root:root /opt/app/compose.yml
sudo chmod 644 /opt/app/compose.yml

PGPASS="$(openssl rand -hex 24)"

sudo install -m 640 -o root -g deploy /dev/null /opt/app/.env
sudo tee /opt/app/.env > /dev/null <<EOF
DATABASE_URL=postgres://app:${PGPASS}@db:5432/app
PORT=3000
DRAIN_DELAY_MS=5000
EOF

sudo install -m 640 -o root -g deploy /dev/null /opt/app/db.env
sudo tee /opt/app/db.env > /dev/null <<EOF
POSTGRES_USER=app
POSTGRES_PASSWORD=${PGPASS}
POSTGRES_DB=app
EOF

unset PGPASS
sudo -u deploy docker compose -f /opt/app/compose.yml up -d --wait db
```

**Why:**
- **One database for both slots,** so data survives a switch.
- **The database has no `ports:` entry.** Only containers on `app-internal` can reach it.
- **The host in `DATABASE_URL` is `db`,** the name of the database service. If they differ, the app never opens its port.
- **PostgreSQL keeps its first password.** It is saved in the volume, so editing the files later does not change it.
- **`IMAGE_REF`** is set by the deploy script, so the Compose file never needs editing.

**Check:** `sudo docker exec db pg_isready -U app` prints `accepting connections`.

### 7.4 Configure Nginx

```bash
echo 'server 127.0.0.1:3001;' | sudo tee /etc/nginx/snippets/upstream-blue.conf
echo 'server 127.0.0.1:3002;' | sudo tee /etc/nginx/snippets/upstream-green.conf
sudo ln -sfn /etc/nginx/snippets/upstream-green.conf /etc/nginx/snippets/active-upstream.conf

sudo tee /etc/nginx/sites-available/app.conf > /dev/null <<'EOF'
upstream app_backend {
    include /etc/nginx/snippets/active-upstream.conf;
    keepalive 16;
}

server {
    listen 80 default_server;
    server_name _;

    # Needs Nginx 1.27.4 or newer. Remove this line on older versions.
    keepalive_min_timeout 10s;

    location / {
        proxy_pass http://app_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
EOF

sudo ln -sfn /etc/nginx/sites-available/app.conf /etc/nginx/sites-enabled/app.conf
sudo rm -f /etc/nginx/sites-enabled/default
nginx -v
sudo nginx -t && sudo systemctl reload nginx
```

**Why:**
- **`active-upstream.conf` is a link** to either the blue or green file, and it decides which slot gets traffic. It has to exist before Nginx can start. It points to green here, so the first deploy goes to blue.
- **`listen 80 default_server`** and removing the `default` site stop Nginx's welcome page from answering instead of your app.
- **`keepalive_min_timeout`** matters for the zero-downtime claim. When Nginx reloads, it closes idle connections, and a client that reuses one at that moment gets a reset. In my test of 14 switches under load, 18 requests failed without this line and none failed with it.

If `nginx -v` is older than 1.27.4, either remove that line and accept a rare reset, or install Nginx from the [nginx.org packages](https://nginx.org/en/linux_packages.html).

Until the first deploy, `curl http://localhost/` returns `502`. That is expected, because no app is running yet.

### 7.5 Install the two scripts

Both are in the repo's `deploy/` folder.

**Script 1: `switch-upstream.sh`.** Save as `/usr/local/sbin/switch-upstream.sh`. It only changes which slot Nginx uses:

```bash
#!/usr/bin/env bash
# Points Nginx at one slot.
# Usage: switch-upstream.sh blue|green   (runs as root, through sudo)
set -euo pipefail

COLOR="${1:-}"
DIR=/etc/nginx/snippets
LINK="$DIR/active-upstream.conf"

# Accept only the two colours.
if [[ "$COLOR" != "blue" && "$COLOR" != "green" ]]; then
  echo "Usage: $0 blue|green" >&2
  exit 2
fi

# Replace the link in one step, so it never points to nothing.
point_link_to() {
  ln -sfn "$1" "$LINK.tmp"
  mv -Tf "$LINK.tmp" "$LINK"
}

# Remember where the link points now, in case we have to go back.
PREVIOUS="$(readlink "$LINK" || true)"

point_link_to "$DIR/upstream-$COLOR.conf"

# Test the config, then reload. If either fails, undo the change.
if ! nginx -t || ! nginx -s reload; then
  echo "ERROR: nginx rejected the change, restoring the previous link" >&2
  if [[ -n "$PREVIOUS" ]]; then
    point_link_to "$PREVIOUS"
  fi
  exit 1
fi

echo "nginx now routes to $COLOR"
```

**Script 2: `deploy-blue-green.sh`.** Save as `/opt/app/deploy-blue-green.sh`. Jenkins runs this one:

```bash
#!/usr/bin/env bash
# Deploys one image with no downtime.
# Usage: deploy-blue-green.sh ghcr.io/<user>/bluegreen-api:<git-sha>
set -euo pipefail

IMAGE_REF="${1:-}"
ALLOWED='^ghcr\.io/muhammadnoor2005/bluegreen-api:[0-9a-f]{7,40}$'
LINK=/etc/nginx/snippets/active-upstream.conf

compose() {
  IMAGE_REF="$IMAGE_REF" docker compose -f /opt/app/compose.yml "$@"
}

switch_to() {
  sudo /usr/local/sbin/switch-upstream.sh "$1"
}

# Show why the new slot failed, then remove it.
discard_new() {
  compose logs --tail 50 "app-$NEW" || true
  compose rm -sf "app-$NEW" || true
}

# Only our own images may be deployed.
if [[ ! "$IMAGE_REF" =~ $ALLOWED ]]; then
  echo "ERROR: refusing to deploy '$IMAGE_REF'" >&2
  exit 2
fi

# ---- Step 1: which colour is live? ----
if [[ "$(readlink "$LINK" || true)" == *upstream-blue.conf ]]; then
  OLD=blue
  NEW=green
  PORT=3002
else
  OLD=green
  NEW=blue
  PORT=3001
fi
echo "Live: $OLD. Deploying $IMAGE_REF to $NEW (port $PORT)"

# ---- Step 2: start the new version in the idle slot ----
compose up -d --no-recreate --wait db
compose pull "app-$NEW"
compose up -d --no-deps --force-recreate "app-$NEW"

# ---- Step 3: wait until it is healthy (30 tries) ----
healthy=no
for attempt in $(seq 1 30); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    healthy=yes
    break
  fi
  sleep 2
done

if [[ "$healthy" != yes ]]; then
  echo "ERROR: $NEW never became healthy. $OLD was not touched." >&2
  discard_new
  exit 1
fi

# ---- Step 4: send users to the new slot ----
if ! switch_to "$NEW"; then
  echo "ERROR: could not switch nginx. $OLD is still live." >&2
  discard_new
  exit 1
fi

# ---- Step 5: ask nginx which slot it really serves ----
live=no
for attempt in $(seq 1 5); do
  if curl -fsS --max-time 3 http://127.0.0.1/version | grep -q "\"slot\":\"$NEW\""; then
    live=yes
    break
  fi
  sleep 1
done

if [[ "$live" != yes ]]; then
  echo "ERROR: nginx does not serve $NEW. Rolling back to $OLD." >&2
  switch_to "$OLD" || true
  discard_new
  exit 1
fi

# ---- Step 6: stop the old slot ----
# "stop" lets the app finish its requests. The container is kept for rollback.
compose stop "app-$OLD" || true
echo "Done: $NEW is live. $OLD is stopped and kept for rollback."
```

**Set the permissions and the `sudo` rule:**

```bash
sudo chown root:root /usr/local/sbin/switch-upstream.sh /opt/app/deploy-blue-green.sh
sudo chmod 755 /usr/local/sbin/switch-upstream.sh /opt/app/deploy-blue-green.sh

echo 'deploy ALL=(root) NOPASSWD: /usr/local/sbin/switch-upstream.sh blue, /usr/local/sbin/switch-upstream.sh green' \
  | sudo tee /etc/sudoers.d/deploy-nginx
sudo chmod 440 /etc/sudoers.d/deploy-nginx
sudo visudo -cf /etc/sudoers.d/deploy-nginx
```

**Why:**
- **Two scripts:** only root may reload Nginx. The small script does just that, and it accepts only `blue` or `green`.
- **Owned by root:** `deploy` can run them but not change them. If `deploy` could edit the switch script, it could run anything as root.

**Check:**

```bash
sudo -u deploy sudo -n /usr/local/sbin/switch-upstream.sh green    # works
sudo -u deploy sudo -n id                                          # must be refused
```

What a deploy does:

```mermaid
flowchart TD
    A[Read the link: which colour is live?] --> B[Start the new image in the other slot]
    B --> C{New slot healthy<br/>within about 60 s?}
    C -- no --> X[Remove new container<br/>Old slot was never touched]
    C -- yes --> D[Switch the link and reload Nginx]
    D --> E{Did Nginx accept it?}
    E -- no --> Y[Restore the link<br/>Remove new container]
    E -- yes --> F{Does Nginx now serve<br/>the new colour?}
    F -- no --> Z[Switch back<br/>Remove new container]
    F -- yes --> G[Stop the old container gracefully<br/>Keep it for rollback]
```

### 7.6 Turn on the firewall

Allow your own IP **before** enabling the firewall, or you will lock yourself out:

```bash
sudo ufw allow from ADMIN_IP to any port 22 proto tcp
sudo ufw allow from CI_IP to any port 22 proto tcp
sudo ufw allow 80/tcp
sudo ufw enable
sudo ufw status
```

UFW does **not** block ports that Docker publishes, because Docker's rules run first. The app is private because the script publishes it on `127.0.0.1` only. Never shorten that to `-p 3001:3000`.

---

## 8. Create the pipeline job and webhook

### 8.1 Create the job

In Jenkins, choose **New Item**, enter a name, select **Pipeline**, then set:

| Field | Value |
|---|---|
| Triggers | Tick **GitHub hook trigger for GITScm polling** |
| Pipeline → Definition | Pipeline script from SCM |
| SCM | Git |
| Repository URL | `https://github.com/muhammadnoor2005/jenkins-practice.git` |
| Credentials | None if public, `github-repo` if private |
| Branch Specifier | `*/main` |
| Script Path | `Jenkinsfile` |

Save, then click **Build Now** once. The webhook only starts a build when the commit differs from the last one Jenkins built, so Jenkins needs a first build to compare against.

### 8.2 Add the webhook

GitHub has to reach Jenkins from the internet. An address like `192.168.x.x` is private, so a home lab needs a tunnel. With [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) installed on Server 1:

```bash
cloudflared tunnel --url http://localhost:8080
```

It prints a public `https://....trycloudflare.com` address. On GitHub, open the repo's **Settings → Webhooks → Add webhook**:

| Field | Value |
|---|---|
| Payload URL | `https://YOUR-TUNNEL.trycloudflare.com/github-webhook/` (**the final `/` is required**) |
| Content type | `application/json` |
| Events | Just the push event |

**Check:** push a commit. GitHub shows a green tick under **Recent Deliveries**, and Jenkins starts a build.

- The address changes each time the tunnel restarts, so you have to update the webhook then.
- The tunnel puts your **whole Jenkins login page** on the internet. Use a strong admin password, keep sign-up disabled, and stop the tunnel when you are not using it.
- To avoid exposing Jenkins, skip the webhook and use **Poll SCM** with `H/5 * * * *`. Jenkins then asks GitHub for changes every five minutes.

---

## 9. The Jenkinsfile, and what changed from the plan

The current file is [`Jenkinsfile`](../Jenkinsfile). These are the differences from the plan and the reason for each:

| Change | Why |
|---|---|
| `--build-arg GIT_SHA=...` on `buildah bud` | Puts the commit into the image, so `/version` proves which build is live |
| `docker-archive:` instead of `oci-archive:` | Trivy reads a Docker archive or an OCI *folder*, but not an OCI `.tar` file |
| Trivy runs twice | The first run writes the JSON report. The second prints a readable table and fails the build |
| `--scanners vuln` | Gitleaks already looks for secrets, so Trivy only checks vulnerabilities |
| `sshUserPrivateKey` instead of `sshagent` | Needs no extra plugin |
| Single quotes around the `ssh` and login commands | The shell reads the secrets, so Jenkins never writes them into the script text |
| `PATH = "/usr/bin:${env.PATH}"` | Makes sure the system Node is found. `PATH+NODE = ...` is not valid in an `environment` block |

Changes to the `Dockerfile`:

| Change | Why |
|---|---|
| `node:22` instead of `node:26` | Matches the Node version that runs the tests |
| `apk upgrade --no-cache` | Fixed 3 HIGH findings in Alpine packages |
| npm, npx, yarn and corepack are deleted | Fixed 36 findings (35 HIGH, 1 CRITICAL) in npm's own dependencies. The app only needs `node` |

---

## 10. Proof tests

Save the output of each test, and put screenshots in `docs/screenshots/`.

### 10.1 Zero downtime

Install the load tester with `sudo apt install hey`. Start a deploy in Jenkins, then run this from another computer **while the deploy stage is running**:

```bash
hey -z 60s -c 10 http://APP_IP/version
```

**Expected:** every response is `200` and there is no error section. Run `curl http://APP_IP/version` before and after to show that the colour and commit changed.

If the switch happens outside the 60 seconds, the result proves nothing. Repeat with a longer `-z`.

### 10.2 Automatic rollback

Do not break `/health` itself, because the unit tests check it and the build stops at the Test stage. Break something the unit tests do not cover. In `src/server.js`, change:

```js
const pool = createPool(config.databaseUrl + '_missing');
```

Push it. The tests still pass, the image is built and scanned, and then the deploy fails because the app cannot find its database.

**Expected:** the deploy stage fails after about 60 seconds, and `curl http://APP_IP/version` shows the **old** commit the whole time. I ran this break locally under load: 280,959 requests, 0 failures. Afterwards, `git revert` the commit and push.

**Manual rollback.** The previous container is kept, so you can return to it without a build:

```bash
sudo docker start app-blue                                    # the colour you want back
curl -fsS http://127.0.0.1:3001/health                        # wait until this works. Green is 3002
sudo /usr/local/sbin/switch-upstream.sh blue
sleep 2                                                       # the reload takes a moment
curl -s http://localhost/version
```

### 10.3 Security gates

**Gitleaks.** Use a separate branch and a random fake key:

```bash
git switch -c proof-gitleaks
echo "aws_key = \"AKIA$(tr -dc 'A-Z2-7' < /dev/urandom | head -c 16)\"" > leak.txt
gitleaks detect --source . --no-git --redact       # check that it is found first
git add leak.txt && git commit -m "Proof: Gitleaks blocks a fake key"
git push -u origin proof-gitleaks
```

The job only builds `main`, so temporarily change **Branch Specifier** to `*/proof-gitleaks` and click **Build Now**. The build should stop at the second stage.

**Clean up fully, and never merge this branch.** Gitleaks scans the whole Git history, including old branches left in the agent's workspace, so later builds would keep failing:

1. Set **Branch Specifier** back to `*/main`.
2. Delete the branch: `git switch main && git branch -D proof-gitleaks && git push origin --delete proof-gitleaks`.
3. Delete the job's folder under the agent's remote root directory on Server 1.

**Trivy.** You already have this proof. The gate blocked real builds with 39 findings before the Dockerfile was fixed. Save the console output of one of those builds before Jenkins deletes it, since it keeps only the last 15.

### 10.4 Save the Jenkins configuration as code

1. Install the **Configuration as Code** plugin.
2. Go to **Manage Jenkins → Configuration as Code → Download Configuration**.
3. Remove the whole `credentials` section before you commit it. Run `gitleaks detect --source . --no-git` to double-check.

---

## 11. Already have it running? Apply only this

If your platform already works with the plan's scripts, these are the changes that matter:

1. Check that the link and Nginx agree, **before** changing anything:

   ```bash
   readlink /etc/nginx/snippets/active-upstream.conf
   curl -s http://localhost/version
   ```

   Both must name the same colour. If they do not, fix that first by running `switch-upstream.sh` with the colour that `curl` shows.
2. Move to Compose. **This causes about a minute of downtime,** so choose a quiet moment.

   First find the volume that holds your data. Use your database container's name if it is not `db`:

   ```bash
   sudo docker ps -a
   sudo docker inspect db --format '{{range .Mounts}}{{.Name}}{{end}}'
   ```

   Then install `compose.yml` and `db.env` as in [7.3](#73-create-the-compose-file-settings-and-database), using your **current** database password, and keep your current `.env`. Do not run the `up` command yet. If the volume name is not `pgdata`, add this line to `/opt/app/.env`:

   ```text
   PGDATA_VOLUME=your-volume-name
   ```

   Replace both scripts with the versions in [7.5](#75-install-the-two-scripts). Then remove the old containers and network. Removing a container does not delete its volume:

   ```bash
   sudo docker rm -f app-blue app-green db
   sudo docker network rm app-internal
   sudo -u deploy docker compose -f /opt/app/compose.yml up -d --wait db
   ```

   Run the pipeline to start the app again.
3. If `nginx -v` is 1.27.4 or newer, add `keepalive_min_timeout 10s;` to the `server` block, then run `sudo nginx -t && sudo systemctl reload nginx`.
4. If `/opt/app/.env` still uses `app_dev_password`, change it. That password is public in this repo. Replace `NEW_PASSWORD` with the output of `openssl rand -hex 24`, then put it in both `.env` and `db.env`:

   ```bash
   sudo docker exec db psql -U app -d app -c "ALTER USER app PASSWORD 'NEW_PASSWORD'"
   sudoedit /opt/app/.env          # put the same password in DATABASE_URL
   sudoedit /opt/app/db.env        # and in POSTGRES_PASSWORD
   ```

   Deploy again straight away. The running app keeps its open connections, but it cannot open new ones with the old password.
5. Add the `from=` limits to both `authorized_keys` files, as in [4.4](#44-create-the-agent-ssh-key) and [7.2](#72-create-the-deploy-user-and-its-ssh-key).

---

## 12. What you can honestly claim on a CV

The plan's sample bullet points say more than this setup does. An interviewer may ask about exactly these points:

| Plan's claim | More accurate |
|---|---|
| "Eliminates Docker socket exposure" | True on the CI server. On the app server, `deploy` is in the `docker` group, which is equal to root |
| "Restricted `sudoers`" | True for Nginx, but the `docker` group gives `deploy` a way around it |
| "0% dropped requests" | Only after you run test 10.1 on your servers. My numbers come from a local test |
| "Automatic rollback in under 30 seconds" | Detecting a bad release takes up to about 60 seconds. Users stay on the old version during that time, so "0 failed requests during a failed release" is the stronger claim, once you have measured it |
| "Immutable images" | The tags are unique per commit, but GHCR does not stop someone overwriting a tag |

Good answers to likely questions:

- **"Why not just run builds on the controller?"** See [section 3](#3-why-jenkins-uses-ssh-to-reach-its-own-machine).
- **"What would you improve first?"** Move Server 2 to rootless Podman, which removes the `docker` group problem.
- **"What about database changes?"** Both versions use the same database during a switch. Each change has to work with the old version too: add new columns first, and remove old ones in a later release.
