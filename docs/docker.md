---
title: Docker on the server
description: See running and stopped containers, start, restart, pause, resume or recreate them, manage images and compose stacks, and open a shell from the Terminal tab.
order: 33
slug: docker
---

# Docker on the server

This page is about **Docker on the remote SSH host**, not the [Connect Docker image](install-linux.md).

## Open a container shell

In the **Terminal** tab on an SSH server, use the **Docker** control. Connect lists **all** containers (`docker ps -a`) in two groups: **Running** and **Stopped** (exited, created or dead), each with its Docker status, for example `Exited (1) 5 minutes ago`. Pick a running one to open a new tab that runs roughly:

```sh
docker exec -it <container> bash 2>/dev/null || docker exec -it <container> sh
```

Click a row (or press its number, 1–9) to open a shell. A **stopped** container is started first (or a paused one is resumed); once it is running, the shell opens. If it exits straight away, you get a toast pointing you to its logs in the **Containers** tab.

Each row also has actions that leave the list open: **Stop** and **Restart** on a running container, **Start** and **Restart** on a stopped one, and **Resume** and **Stop** on a paused one. Stop and Restart ask for a quick confirmation; the row shows progress and the list refreshes in place. Errors show as a toast. With **Use sudo** on, these actions go through sudo too.

If the server has no containers at all, you get a clear toast.

## Containers tab

The **Containers** tab lists every container, running ones first, then paused, then stopped, with counts (for example `3 running · 2 stopped · 5 total`). **Show stopped** is on by default. Select a container to:

- **Start** a stopped (exited, created or dead) container, or **Restart** it (Restart also works on a stopped container and simply starts it)
- **Stop** a running container (with a few seconds to undo)
- **Pause** a running container and **Resume** it later
- See its full status, logs, stats, environment, ports and mounts
- **Redeploy** a docker compose service (pulls its image and runs `docker compose up -d` for that service), or **Recreate** any other container — see below

### Recreate a container

For a container that wasn't started by compose, **Recreate** rebuilds the `docker run` command from `docker inspect` (name, restart policy, network, ports, volumes and bind mounts, environment and labels that differ from the image, capabilities, devices, memory/CPU limits, extra hosts, log driver, and a changed entrypoint or command) and shows it so you can check or edit it. Then Connect:

1. pulls the image (untick **Pull the image first** to skip it),
2. renames the current container to `<name>-old-…` and stops it,
3. runs the new container,
4. removes the old one (or keeps it, stopped, if you tick **Keep the old container**).

If the new container fails to start, Connect removes it and renames and restarts the original, so you're back where you started. Settings `docker inspect` can't express as `docker run` flags (for example a second network attached with `docker network connect`) aren't copied — add them to the command before you confirm.

## Images and Stacks

The **Containers / Images / Stacks** switch at the top of the Containers tab adds two more views:

- **Images** lists every image (`docker image ls`) with its size, age and the containers using it. **Pull** updates one image, or type a name like `nginx:1.27` and pull it. **Remove** is off for images a container uses. **Prune unused…** runs `docker image prune -a -f` after you type `prune`.
- **Stacks** lists docker compose projects (`docker compose ls -a`) with their status, compose files and containers. **Up**, **Stop**, **Restart**, **Pull & redeploy** (`pull` then `up -d`) and **Down…** run against the project's recorded compose files. Down asks first and keeps volumes. Stacks needs Docker Compose v2 (`docker compose`) on the server.

Each action opens a log window with Docker's output.

## Requirements on the server

- Docker installed and reachable for your SSH user (often membership in the `docker` group)  
- Permission to exec into the container  

Installing [Uiable](install-uiable.md) from Connect can install Docker first when needed (official get.docker.com / distro packages) — that path is separate from day-to-day exec.

## Related

[Terminal](terminal.md) · [Health & alerts](health-alerts.md)

## Root Docker via terminal Use sudo

If `docker` on the server requires sudo (user not in the `docker` group), tick **Use sudo** on the Terminal tab before opening a Docker shell. New tabs run as root with the saved sudo password, so `docker ps` / `docker exec` work without typing sudo each time. With **Use sudo** on, the **Docker** control also lists and starts containers through sudo (passwordless sudo first, then the saved password).

