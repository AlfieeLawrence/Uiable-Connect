---
title: Connections
description: Add and edit SSH, Telnet, and serial connections, jump hosts, SSH keys and agents, ssh config import, test auth, and find hosts on your network.
order: 20
slug: connections
---

# Connections

Everything starts with a saved connection in the sidebar.

## Add a connection

1. Click **+ Add connection** (or the empty-state button).  
2. Choose the type your platform supports:
   - **SSH** — full feature set (overview, files, forwards, health, alerts, history)  
   - **Telnet** — desktop / Docker web (not on mobile)  
   - **Serial** — USB or paired Bluetooth COM/serial ports; **desktop only**. Docker can't reach hardware ports; on phones the Serial option is shown greyed out with the reason (iOS doesn't let apps open serial ports; the Android app doesn't support it yet)  
   - **Local terminal** — desktop: a shell on this device (commands only; not a full TTY for apps like vim)  
3. Fill in name, host, port, and username as needed.  
4. Auth for SSH:
   - Password  
   - SSH private key (paste or choose a file) with optional passphrase  
   - **Key + password** — key tried first, password as fallback  
   - **A saved key** from your key vault (see [SSH keys](#ssh-keys)) — pick it under the key field  
   - **Agent** — desktop and Docker: sign in with keys held by ssh-agent (`SSH_AUTH_SOCK`), the Windows OpenSSH agent, or Pageant. Connect never sees the private key. Not on mobile.  
5. Optional **sudo password** for installs, admin commands, and **Files → Use sudo** / **Save as sudo** on that server.  
6. **Test**, then save.

On first SSH connect, desktop shows the server’s **SHA256 host key fingerprint** for you to confirm. If the key changes later, Connect blocks the session until you **Trust new key**.

If the server asks for a one-time code or Duo response at sign-in, Connect shows the server's question in a dialog. The saved password only answers password prompts ([details](security.md#one-time-codes-duo-and-other-server-prompts)).

## Find hosts on your network

On desktop (not mobile), the add-connection dialog includes **Find on my network**. It scans for hosts with SSH open and lets you pick one. Nothing found → toast explaining the scan came up empty.

## Import OpenSSH config

In the add-connection dialog, **Import ssh config file…** reads an OpenSSH config and adds each `Host` entry (wildcard-only entries such as `Host *` are skipped):

- **Desktop** reads `~/.ssh/config` directly.
- **Docker web** lets you choose the file.
- **Mobile** lets you paste the file's text.

Connect copies `HostName`, `User`, `Port` and `ProxyJump` (as the jump host when that host is also imported). On desktop, `IdentityFile` keys that can be read are imported with the entry; anywhere else, or if a key file can't be read, the entry is saved for key sign-in and a toast lists the keys to add yourself. `Match` blocks and `Include` aren't followed.

## SSH keys

**Settings → SSH keys** (desktop and Docker web) is a vault for your private keys. They're encrypted like your other secrets.

- **Generate ed25519 key** creates a new key, with an optional passphrase.
- **Import a private key…** adds an existing OpenSSH or PEM key. Importing the same key twice is refused.
- **Copy public key** / **Save .pub** give you the public half.
- **Install on server…** adds the public key to `~/.ssh/authorized_keys` on a connected server, like `ssh-copy-id`: it creates `~/.ssh` with the right permissions and never adds a key twice. Leave **switch this connection to key sign-in** ticked and Connect tests the key, then switches the connection to it and removes the saved password.
- When editing a connection, pick a vault key under **SSH key** instead of pasting one.

Deleting a key from the vault doesn't remove it from servers' `authorized_keys`, or from connections that already use it. The phone app doesn't have a vault yet: paste a key into the connection instead.

## Edit, reconnect, multiple servers

- Open a server from the sidebar; Connect keeps several servers usable at once.  
- Edit saved details from the server’s settings/edit controls in the UI.  
- Secrets stay encrypted at rest (platform-specific store). Never paste production passwords into the activity History — that log stores **events only**, not secrets or terminal I/O.

## Automatic reconnect

If an SSH connection drops unexpectedly (Wi-Fi change, server reboot, VPN blip), Connect reconnects by itself. This works on desktop, Docker/web and mobile.

- It retries after **1, 2, 5, 10 and then every 30 seconds**, for up to 10 minutes. A banner shows the countdown and the last error, with **Reconnect now** and **Cancel**.
- It stops straight away on errors a retry can't fix: a wrong password, a changed host key, or a refused sign-in.
- Your terminal tabs stay open. When the connection is back, each tab gets a new shell, with a line marking where the old session ended. Programs that were running in the old shell aren't restored; use tmux (**+ tmux**) for work that must survive.
- Port forwards that were running are started again.
- **Use sudo** in Files and the terminal is switched off after a reconnect. Tick it again when you need it.
- **Disconnect**, removing a server and restoring a backup never trigger a reconnect.
- Turn it off per connection with **Reconnect automatically if the connection drops** when editing the connection. It's on by default, and it only applies to SSH (not Telnet, serial or local shells).

## Jump hosts

Pick **Jump host** when editing a connection to reach a server through another saved SSH connection (like `ProxyJump`). This works on desktop, Docker web, and the phone apps. On phones, the jump host must be a plain SSH connection (no chained jump hosts), and you need to have connected to it on its own once so its host key is confirmed.

## Related

[Terminal](terminal.md) · [Port forwards](port-forwards.md) · [Install Uiable](install-uiable.md) · [Backup](backup-restore.md)

## Serial (USB / Bluetooth) on Windows

1. Plug in a USB serial adapter (or pair a Bluetooth SPP device in Windows Settings — it appears as a COM port).
2. Close other apps that may hold the port (Arduino IDE, PuTTY, etc.).
3. Add connection → **Serial** → pick `COMx` → baud → **Test**. You should see “Serial port opened”.
4. Save and Connect to open a terminal on that port.

Serial is desktop-only (not in the Docker/web or mobile builds).
