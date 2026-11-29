---
title: Health and alerts
description: Read-only health checks, threshold alerts with system notifications, and Uiable's alerts with acknowledge.
order: 41
slug: health-alerts
---

# Health and alerts

Available on **SSH** connections.

## Overview (Home)

While the overview tab is open, Connect polls inexpensive stats about every **3 seconds** (slower when the window is hidden): CPU, RAM, swap, load, uptime, and disks. Stats pause when you leave the tab.

## Health tab

Read-only checks such as:

- Listening ports and firewall hints  
- Pending updates / reboot required  
- Docker images  
- SSH config  
- Disk and inodes  
- Failed services  

Nothing on this tab changes the server by itself. Missing tools or lack of sudo show as unknown / “?” style results. **Refresh package lists** runs `apt update` (or dnf/apk equivalent) **only when you tap it**, and needs sudo.

## Alerts tab

Define rules per server for CPU, RAM, disk, load, swap, and disconnects:

- Threshold  
- “For N seconds” duration  
- Cooldown between notifications  

Rules are saved per server. They are evaluated **only while Connect is running and connected**. You get a **system notification** plus an in-app message. In the Docker web UI, allow **browser notifications** when prompted.

## Uiable alerts

When [Uiable](install-uiable.md) runs on the server, the top of the **Alerts** tab lists the alerts Uiable fired (disk, CPU, services, backups, certificates and so on), newest first, with how many are still open. New ones also show up in the notification bell.

To **acknowledge** alerts from Connect (one, the ones you tick, or all), add a Uiable API token:

1. In Uiable, open **Settings → API tokens** and create a token with the **admin** role and full scope (a read-only token can list but not acknowledge).
2. In Connect, click **Add a Uiable API token** on the Alerts tab and paste it. Connect checks it against Uiable before saving it, encrypted, with that server. **Token…** changes or removes it.

Connect talks to Uiable over your SSH connection on the server's loopback (`curl`, or `node` inside the `uiable` container if curl is missing). The token goes on stdin, never on a command line. Acknowledging is recorded in Uiable's audit log.

Without a token, on the phone app, or on Uiable older than 1.2.9, the list is **read-only**, read from Uiable's data directory. Tick **Show acknowledged** to see alerts already dealt with, and who acknowledged them.

## History

The **History** tab records connection, forward, file, and command **events**. It never stores passwords, keys, file contents, or terminal I/O. You can turn it off or clear it anytime.

## Related

[Terminal](terminal.md) · [Install Uiable](install-uiable.md)
