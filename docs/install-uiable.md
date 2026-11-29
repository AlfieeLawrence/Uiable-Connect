---
title: Install or update Uiable on a server
description: Detect Uiable, choose port and bind, optional first account, and run the installer over SSH.
order: 40
slug: install-uiable
---

# Install or update Uiable on a server

[Uiable](https://github.com/AlfieeLawrence/uiable) ([docs](https://github.com/AlfieeLawrence/uiable/tree/main/docs)) is the self-hosted dashboard that runs *on* the Linux server. Connect can install or update it for you over SSH.

## Detect

On a connected SSH server, Connect probes for Uiable (including via `/api/state` on candidate ports). The overview shows whether the dashboard is reachable and on which port. Actions offer **Install**, **Update to …**, or **Up to date**.

## Install configuration

Before a fresh install you can choose:

| Setting | Options | Notes |
| --- | --- | --- |
| **Port** | 1–65535 (default `8080`) | Where Uiable listens on the server |
| **Bind address** | `127.0.0.1` (localhost only) or `0.0.0.0` (all interfaces) | Localhost-only is safest when you only reach Uiable through Connect’s SSH tunnel |
| **First account username / password** | Optional | Creates the admin during install if setup is still needed. Leave blank to set the account on first open in the browser |

Updates keep existing port/bind from `/opt/uiable/.env` when present so day-to-day settings do not drift unexpectedly.

## Two confirmations before a fresh install

Installing Uiable gives it root-level control of the server, so a fresh install asks twice before anything runs:

1. **What will be installed:** a privileged Docker container with full host access, the port and bind address it will listen on, and that it downloads the release and pulls / builds the Docker image (installing Docker first if it is missing).
2. **A separate typed check:** type the server's name or `INSTALL`, then press the red **Install** button. **Cancel** is focused by default.

Escape, Cancel or a click outside the dialog cancels at either step, and nothing is changed on the server. This applies everywhere Install Uiable appears (Overview card, the Uiable tab / getting-started checklist, desktop, Docker web and mobile). Updates of an existing install keep the single confirmation.

## What the job does

After you confirm, Connect runs a **detached job on the server** and streams the log live.

- The release zip is checked against the release's `checksums.txt` (and GitHub's asset digest) **before** it is unpacked. A missing or mismatched checksum stops the install, and nothing on the server is changed.

- Needs **root** (or sudo). Saved sudo password is used when required; otherwise you are prompted. The password goes to sudo on stdin and is **never logged**.  
- If **Docker** is missing, Connect installs it first (get.docker.com on Debian/Ubuntu/Raspbian/Fedora/CentOS/RHEL; apk on Alpine; pacman on Arch), starts the service, and adds your user to the `docker` group. Other distros stop with a message. An **existing** Docker install is never rewritten.  
- If Docker exists but **Compose** is missing, Connect stops and asks you to install the compose plugin — it will not mutate an existing Docker setup.  
- Updates preserve accounts and the `uiable-data` volume; a backup of `/opt/uiable` is written to `/opt/uiable.backup-<date>.tar.gz` first.

When Uiable listens on localhost only, open it with **Open Uiable dashboard** so the SSH tunnel reaches `127.0.0.1` on the server.

## Related

[Port forwards](port-forwards.md) · [Connections](connections.md) · [Uiable docs](https://github.com/AlfieeLawrence/uiable/tree/main/docs) · [Uiable on GitHub](https://github.com/AlfieeLawrence/uiable)

## Uiable tab in Connect

When Connect detects Uiable on an SSH server (reachable dashboard or installed files), an **Uiable** tab appears next to **History**.

- **Open here** — embeds the dashboard in the tab over an SSH tunnel (same forward id as Open Uiable dashboard).
- **Detach** / **Open in window** — opens in a Connect BrowserWindow.
- **System browser** — opens in your default OS browser.
- On **Ports**, **open** still uses the system browser (unchanged).

If the tab shows “not responding”, start Uiable on the server and use **Re-check**.

