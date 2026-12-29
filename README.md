# Zero-Downtime Blue-Green Delivery with Jenkins

A Jenkins pipeline that tests, scans, builds and deploys a small API across two servers, without taking the API offline.

**Want to build it yourself?** Follow the [setup guide](docs/SETUP_GUIDE.md). It covers every step from two empty servers.

**Contents:** [Overview](#1-project-overview) · [Architecture](#2-architecture-diagram) · [Pipeline](#3-cicd-pipeline-diagram) · [Stack](#4-technology-stack) · [Jenkins setup](#5-jenkins-setup) · [Stages](#6-pipeline-stages) · [Jenkinsfile](#7-jenkinsfile) · [Webhook](#8-webhook-integration) · [Credentials](#9-credentials-management) · [Screenshots](#10-build--deployment-screenshots) · [Failures](#11-failure-handling) · [Testing](#12-testing--validation) · [Troubleshooting](#13-troubleshooting) · [Limitations](#14-limitations--future-improvements)

---

## 1. Project Overview

Every push to `main` goes through secret scanning, unit tests, an image build and a vulnerability scan. If all of them pass, the new version is deployed next to the running one, and traffic moves over only after the new version proves it is healthy.

What the project demonstrates:

- **Build isolation.** Builds run as a separate Linux user that cannot read Jenkins' secrets. The Jenkins controller itself runs no builds.
- **Image builds without a Docker daemon.** Buildah builds the image without root rights.
- **Security gates.** Gitleaks blocks leaked secrets. Trivy blocks images with fixable HIGH or CRITICAL vulnerabilities.
- **Blue-green deployment.** Two slots, blue and green, take turns being live behind Nginx.
- **Automatic rollback.** A release that fails its health check never receives traffic.

### The application

The app is a small Express and PostgreSQL API. It is simple on purpose, because the pipeline is the point of the project.

| Endpoint | What it does |
|---|---|
| `GET /health` | Runs `SELECT 1` on the database. Returns `200`, or `503` if the database is down or the app is shutting down |
| `GET /version` | Returns the deployed commit and the slot: `{"git_sha":"08c2b75","slot":"blue"}` |
| `GET /api/items` | Lists the latest 100 items, with the slot and commit that wrote each one |
| `POST /api/items` | Adds an item from `{"name":"..."}`. Returns `201`, or `400` if the input is invalid |
| `GET /metrics` | Prometheus metrics, including request counts, latency and `app_info{git_sha,slot}` |

### Run it on your computer

You need Docker with Compose. This starts the database and both slots:

```sh
export GIT_SHA=$(git rev-parse --short HEAD)
docker compose up -d --build
curl localhost:3001/version      # blue
curl localhost:3002/version      # green
curl -X POST localhost:3001/api/items -H 'content-type: application/json' -d '{"name":"test"}'
curl localhost:3002/api/items    # written through blue, read through green
docker compose down
```

The app reads these environment variables:

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string. Required |
| `SLOT_COLOR` | `blue` or `green`. Required, and set when the container starts, so one image works in both slots |
| `GIT_SHA` | The commit, built into the image |
| `PORT` | Default `3000` |
| `DRAIN_DELAY_MS` | How long `/health` returns `503` before the app stops. Default `5000` |

---

## 2. Architecture Diagram

```mermaid
flowchart TB
    Dev[Developer] -->|git push| GH[GitHub]
    GH -->|webhook| JC

    subgraph CI[CI server]
        JC[Jenkins controller<br/>0 executors] -->|SSH on 127.0.0.1| AG[Build agent<br/>user: jenkins-agent]
    end

    AG -->|clone| GH
    AG -->|push image| REG[(GHCR<br/>container registry)]
    AG -->|SSH as deploy| DS

    subgraph APP[App server]
        DS[Deploy script] -->|switches| NG[Nginx :80]
        NG -->|live| B[app-blue :3001]
        NG -.->|idle| G[app-green :3002]
        B --> DB[(PostgreSQL)]
        G --> DB
    end

    REG -->|docker pull| DS
    User[Users] --> NG
```

- The controller and the agent are on the same machine but run as **different Linux users**. SSH is how Jenkins starts the agent as that other user. The guide explains [why this matters](docs/SETUP_GUIDE.md#3-why-jenkins-uses-ssh-to-reach-its-own-machine).
- Both slots use one database, so data survives a switch.
- The app ports listen on `127.0.0.1` only. Users can reach the app only through Nginx.

---

## 3. CI/CD Pipeline Diagram

```mermaid
flowchart TD
    P[Push to main] --> C[1. Checkout and tag]
    C --> S{2. Secrets found?}
    S -- yes --> F[Build fails<br/>Old version stays live]
    S -- no --> T{3. Tests pass?}
    T -- no --> F
    T -- yes --> B[4. Build image]
    B --> V{5. Fixable HIGH or<br/>CRITICAL findings?}
    V -- yes --> F
    V -- no --> U[6. Push image to GHCR]
    U --> D[7. Start new version in the idle slot]
    D --> H{Healthy?}
    H -- no --> F
    H -- yes --> N[Switch Nginx]
    N --> K{Nginx serves<br/>the new slot?}
    K -- no --> R[Switch back] --> F
    K -- yes --> O[Stop the old slot<br/>Deploy complete]
```

---

## 4. Technology Stack

| Area | Tool | Role |
|---|---|---|
| CI/CD | Jenkins LTS | Runs the pipeline |
| Source control | Git, GitHub | Hosts the code and sends the webhook |
| Secret scanning | Gitleaks | Blocks committed secrets |
| Image build | Buildah | Builds images without a daemon or root |
| Vulnerability scanning | Trivy | Scans the finished image |
| Registry | GitHub Container Registry (GHCR) | Stores one image per commit |
| Runtime | Docker Engine with Compose | Runs the app and database on the app server |
| Reverse proxy | Nginx | Sends traffic to the live slot |
| Application | Node.js 22, Express | The API |
| Database | PostgreSQL 19 | Stores the items |
| Operating system | Ubuntu Linux | Both servers |

---

## 5. Jenkins Setup

The [setup guide](docs/SETUP_GUIDE.md#4-server-1-jenkins-and-the-build-agent) has the full commands. In short:

1. Install Java 21 and Jenkins LTS on the CI server, with the suggested plugins.
2. Install the tools the pipeline calls directly: Node.js 22, Buildah with `passt`, Trivy and Gitleaks.
3. Create the user `jenkins-agent`, with no `sudo` rights and no Docker access.
4. Add it in Jenkins as an SSH node on `127.0.0.1` with the label `linux-build`.
5. Set the built-in node to **0 executors**, so no build can run as the `jenkins` user.
6. Add the [credentials](#9-credentials-management), then create the pipeline job from this repo.

Required plugins: Pipeline, Git, GitHub, Credentials Binding, SSH Build Agents and Timestamper.

---

## 6. Pipeline Stages

| # | Stage | What it does | Fails when |
|---|---|---|---|
| 1 | Checkout & Tag | Clones the repo and names the image after the commit | The repo cannot be read |
| 2 | Secret Scan | Gitleaks scans the code and Git history | A secret is found |
| 3 | Test | `npm ci && npm test` | A test fails |
| 4 | Build OCI Image | Buildah builds the image and saves a copy for scanning | The build fails |
| 5 | Vulnerability Gate | Trivy scans the image and saves a JSON report | A fixable HIGH or CRITICAL finding exists |
| 6 | Push Immutable Image | Pushes the image to GHCR | Login or push fails |
| 7 | Blue-Green Deploy & Verify | Runs the deploy script on the app server over SSH | The new version is unhealthy, or the switch fails |

Secrets and tests are checked first because they are quick. The image is pushed only after it passes the scan.

---

## 7. Jenkinsfile

The pipeline is defined in the [`Jenkinsfile`](Jenkinsfile). The settings that matter most:

| Setting | Why |
|---|---|
| `agent { label 'linux-build' }` | Runs builds only on the isolated agent |
| `disableConcurrentBuilds()` | Stops two deploys from competing for the same slot |
| `timeout(time: 15, unit: 'MINUTES')` | Ends a build that hangs |
| `--build-arg GIT_SHA=...` | Lets `/version` show which commit is live |
| `docker-archive:` | Saves the image in a format Trivy can read |
| `--ignore-unfixed` | Blocks only on vulnerabilities that already have a fix |
| `withCredentials` with single-quoted `sh '''...'''` | Lets the shell read the secrets, so they are not written into the script text |
| `post { cleanup { ... } }` | Removes the image from the agent after every build |

---

## 8. Webhook Integration

1. The Jenkins job has **GitHub hook trigger for GITScm polling** turned on.
2. The GitHub repo has a webhook for push events, pointing to `https://<jenkins-address>/github-webhook/`. The final `/` is required.
3. On a push, GitHub calls Jenkins. Jenkins checks the repo for a new commit and starts a build if there is one.

The Jenkins server here is on a private network, so GitHub reaches it through a Cloudflare tunnel. The free tunnel gets a new address each time it restarts, and the webhook then has to be updated.

---

## 9. Credentials Management

No credentials for the servers or the registry are stored in this repo. They are kept in the Jenkins credentials store:

| Jenkins ID | Type | Used for |
|---|---|---|
| `local-agent-ssh` | SSH key | Controller logs in to the build agent |
| `app-server-deploy-ssh` | SSH key | Pipeline logs in to the app server as `deploy` |
| `ghcr-pat` | User name and token | Pushes images. The token has only the `write:packages` permission and the read access that comes with it |
| `github-repo` | User name and token | Reads the repo. Needed only if it is private |

- **During a build,** secrets are available only inside the `withCredentials` block that needs them, and Jenkins masks them in the log.
- **On the app server,** the database password is in `/opt/app/.env`, which only root and `deploy` can read.
- **In this repo,** `docker-compose.yml` contains a default password for local use only. Do not use it on a server.

---

## 10. Build & Deployment Screenshots

<!--
  To add a screenshot: save it under docs/screenshots/ with the name below,
  then replace "To add" with:  ![short description](docs/screenshots/NAME.png)
  Crop out tokens, tunnel addresses and anything else private first.
-->

| What it shows | File name | Screenshot |
|---|---|---|
| All seven stages green | `pipeline-success.png` | To add |
| Console output of a successful deploy | `deploy-console.png` | To add |
| Trivy blocking a build | `trivy-blocked.png` | To add |
| Gitleaks blocking a build | `gitleaks-blocked.png` | To add |
| `/version` before and after a switch | `version-switch.png` | To add |
| Agent online, controller with 0 executors | `jenkins-nodes.png` | To add |

---

## 11. Failure Handling

If any stage fails, the later stages are skipped. Nothing reaches the app server until stage 7.

| Failure during a deploy | What the deploy script does |
|---|---|
| New version never becomes healthy | Prints its logs, removes it and fails the build. The live slot is not touched |
| Nginx rejects the new config | Restores the previous setting and removes the new container |
| Nginx does not serve the new slot after the switch | Switches back to the old slot and removes the new container |

**After a successful deploy,** the old container is stopped but kept, so you can [roll back by hand](docs/SETUP_GUIDE.md#102-automatic-rollback) without a new build.

**Notifications are not set up yet.** A failed build shows only in Jenkins.

The server's Compose file and both scripts are in [`deploy/`](deploy/). The [setup guide](docs/SETUP_GUIDE.md#75-install-the-two-scripts) explains how to install them.

---

## 12. Testing & Validation

**Seen in the Jenkins pipeline**

| Check | Result |
|---|---|
| Unit tests on the build agent | 9 of 9 passed |
| Trivy gate on a vulnerable image | Blocked it, with 39 findings. It passed after the Dockerfile was fixed |
| Push to GHCR, then pull on the app server | Worked |
| Webhook starting a build | Worked |

**Tested on a local copy**, with the same scripts, a real Nginx and PostgreSQL, and constant requests during each test:

| Check | Requests | Failed |
|---|---|---|
| 14 switches between blue and green | 85,435 | 0 |
| Deploying a release that cannot start | 280,959 | 0 (the old version stayed live) |

The first result needs the Nginx setting `keepalive_min_timeout`. Without it, 18 requests failed over 14 switches.

**Still to be measured on the real servers:** downtime during a Jenkins deploy, automatic rollback, and Gitleaks blocking a build. The guide has the [steps for each](docs/SETUP_GUIDE.md#10-proof-tests).

Run the unit tests yourself with `npm ci && npm test`. They do not need a database.

---

## 13. Troubleshooting

Problems met while building this project:

| Symptom | Cause | Solution |
|---|---|---|
| `(PATH + NODE) is a binary expression` | `PATH+NODE` is not valid in an `environment` block | `PATH = "/usr/bin:${env.PATH}"` |
| `could not find pasta` | Buildah's network helper was missing | `sudo apt install passt` |
| `file manifest.json not found in tar` | Trivy cannot read an OCI `.tar` file | Save the image as `docker-archive:` |
| Trivy found 36 issues in `npm` packages | They came with the Node base image, not the app | Delete npm from the final image |
| Trivy found 3 issues in Alpine packages | The base image was behind on updates | `apk upgrade --no-cache` in the Dockerfile |
| `DNS: transient error` during `apk upgrade` | Temporary DNS failure | Run the build again |
| `No such DSL method 'sshagent'` | The SSH Agent plugin was not installed | Use `sshUserPrivateKey` instead |
| `deploy-blue-green.sh: Permission denied` | The script was not executable | `chmod 755`, owned by root |
| `permission denied ... docker.sock` | `deploy` was not allowed to use Docker | Add it to the `docker` group ([see limitations](#14-limitations--future-improvements)) |
| `/opt/app/.env: no such file` | The env file was never created | Create it, readable only by root and `deploy` |
| `port is already allocated` | The local Compose stack was running on the app server | `docker compose down` there |
| `Connection reset by peer` on `/health` | The host name in `DATABASE_URL` did not match the database container | Make the two names the same |

---

## 14. Limitations & Future Improvements

| Limitation | Improvement |
|---|---|
| `deploy` is in the `docker` group, which is equal to root on the app server | Run the containers with rootless Podman |
| The controller and agent share one machine | Move the agent to its own server |
| The app server is a single point of failure | Add a second one behind a load balancer |
| No HTTPS | Add a domain and a Let's Encrypt certificate |
| No failure notifications | Send email or Slack messages from the `post` block |
| The free tunnel exposes the whole Jenkins site, and its address changes | Use a fixed address that allows only `/github-webhook/` |
| Only `main` is built | Use a multibranch pipeline to check pull requests before merging |
| Image tags can be overwritten in GHCR | Deploy by image digest |
| The agent stays logged in to GHCR after a push | Run `buildah logout` in the `post` block |
| Jenkins is configured by hand | Use the Configuration as Code plugin |
| Database changes are not versioned, and there are no backups | Add a migration tool and scheduled backups |
| `/metrics` is public, and nothing collects it | Block it in Nginx, and add Prometheus and Grafana |
