---
title: Security and sign-in
description: How saved passwords are protected, the desktop master password, web sign-in sessions and 2FA, one-time-code prompts, and verified Uiable installs.
order: 44
slug: security
---

# Security and sign-in

## Saved passwords, keys and passphrases (desktop)

Connect encrypts saved secrets with your system keyring: Windows DPAPI, the macOS Keychain, or the Linux secret service (GNOME Keyring / KWallet), all through Electron safeStorage.

Some Linux desktops have no keyring running. Older versions then saved secrets base64-encoded, which anyone who can read the file can decode. Connect no longer does that silently. When it can't use the keyring, it shows **Passwords can't be stored securely** and gives you two choices:

- **Use a master password.** Secrets are encrypted with AES-256-GCM, using a key derived from your master password with scrypt. You type the master password once each time Connect starts (or when it first needs a secret). If you forget it, those saved secrets can't be recovered; re-enter them.
- **Don't save passwords.** Passwords you type are kept in memory until Connect closes and are never written to disk.

Until you choose, saving a server with a password is refused, and nothing is written. You can change the choice later in **Settings → Security**.

Old base64 values are counted and listed in that dialog. They're re-encrypted with your choice (or moved off disk if you pick "don't save"). When a keyring becomes available, every saved secret moves to it automatically at the next start.

Mobile uses the Android Keystore / iOS Keychain. Docker uses `/data/secret.key` or `UC_SECRET`.

## Desktop app hardening

- The window runs with `contextIsolation`, `sandbox` and no Node integration. A Content-Security-Policy allows only the app's own scripts.
- Links open in your browser only for `http:`, `https:` and `mailto:`. Other schemes (`file:`, `smb:`, custom protocol handlers) are blocked.
- Embedded pages (the Uiable dashboard tab) can't get a preload or Node. They can only load `http(s)`, and any navigation to another scheme is blocked.

## Web / Docker sign-in

Set `UC_PASSWORD` to require a password. Each sign-in gets its own random session token. Only a hash of the token is stored (in `/data/sessions.json`), so a restart keeps you signed in.

- Sessions expire after **7 days idle** or **30 days** at most. The cookie is rotated daily, is `HttpOnly` and `SameSite=Strict`, and is `Secure` behind HTTPS.
- **Sign out** (Settings → Sign-in) ends that session on the server, not just in the browser.
- **Settings → Sign-in → Signed-in browsers** lists every signed-in browser (device, IP, last seen). You can end one session or **Sign out everywhere else**. Ended sessions are disconnected immediately.
- **Two-factor (TOTP):** set `UC_TOTP_SECRET` to a base32 secret and add it to your authenticator app (for example `otpauth://totp/Uiable%20Connect?secret=YOURSECRET`). The login page then asks for the 6-digit code as well.

Generate a secret with, for example, `head -c 20 /dev/urandom | base32`.

## Web reconnects

If the connection between your browser and the Connect server drops, the page shows **Reconnecting to Uiable Connect…** (with the attempt number). Anything you type is kept and sent in order once it's back, never twice. Missed terminal output is replayed from a buffer of the last 5000 events (`UC_EVENT_RING`). If the gap is too big, or the server restarted, the page reloads its state.

## One-time codes, Duo and other server prompts

Some servers ask for more than a password during keyboard-interactive sign-in, such as a verification code, a Duo choice or a token. Connect answers only password-looking prompts (hidden input whose text says "password", but not "one-time password") with the saved password. Everything else opens a dialog showing the server's own question. The dialog times out after 2 minutes, and **Cancel** stops the sign-in. This works on desktop and in the web/Docker build. On **Android** the native SSH plugin routes prompts the same way (password prompts get the saved password, anything else opens the dialog). On **iPhone and iPad** the SSH library has no keyboard-interactive support, so servers that need a one-time code can't be used from iOS yet.

## Verified Uiable installs

**Install Uiable** downloads the release zip from GitHub and checks it against the release's `checksums.txt` (and GitHub's own asset digest; the two must agree) before unpacking. If the checksum is missing, the two sources disagree, or the downloaded file doesn't match, the install stops and nothing is changed on the server.

## Related

- [Install on Linux / Docker](install-linux.md)
- [Install Uiable on a server](install-uiable.md)
- [Troubleshooting](troubleshooting.md)
