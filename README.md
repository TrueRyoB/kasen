# Kasen - reminder desktop client

<img src="resources/screenshot.png" alt="Screenshot from a user" width="500" style="border-radius: 5px;"/>

image: a sample screenshot of a release [v.0.1.8](https://github.com/TrueRyoB/reminder-ios-proxy-desktop-client/releases/tag/v0.1.8)

An unofficial Windows client/daemon for iCloud Reminders, built to work
around the poor UX of [iCloud.com Reminders for Web](https://icloud.com/reminders)
on Windows: no real-time notifications, no manual reordering, and no quick
priority/flag/list editing.

It talks directly to the same private CloudKit web API that icloud.com's own
Reminders page uses — there is no official public API for Reminders, and (as
of iOS 13 / macOS Catalina) CalDAV no longer carries the modern Reminders
format at all.

## ⚠️ Disclaimer

This project uses an undocumented, private Apple API by replaying the same
requests icloud.com's own web frontend makes, authenticated with your own
Apple ID session. It is not affiliated with or endorsed by Apple. Apple can
change this API at any time without notice, which may break this tool.
Use at your own risk, on your own account.

## Download (desktop app)

The desktop app — **reminder** — is the primary way to use this project. Get the
latest installer or disk image from the
[Releases page](https://github.com/TrueRyoB/reminder-ios-proxy-desktop-client/releases):

| File | Notes |
|---|---|
| `reminder_<version>_x64-setup.exe` | NSIS, per-user install. **Recommended.** |
| `reminder_<version>_x64_en-US.msi` | MSI alternative; normally unnecessary. |
| `reminder_<version>_aarch64.dmg` | Apple Silicon macOS disk image. |

The Windows installer is **not code-signed**, so Windows SmartScreen will warn
on first run — choose *More info* → *Run anyway*.

The macOS app is ad-hoc signed so its bundle integrity can be checked, but it is
**not** signed with an Apple Developer ID and is **not notarized**. On first
launch, Control-click the app and choose *Open*, or use *System Settings →
Privacy & Security → Open Anyway*. This free release uses no Apple certificate,
Apple ID, or notarization secrets.

Requirements: Windows 10/11 x64 or Apple Silicon macOS, and an Apple ID with
two-factor authentication. Notifications only fire while the app is running
(it lives in the system tray; closing the window hides it rather than quitting),
because Apple exposes no push mechanism for Reminders.

The CLI below (`reminder-proxy-client`) is a debugging/verification tool for the
same core library, not the intended end-user surface.

## Where your credentials live

| Secret | Stored | Protection |
|---|---|---|
| iCloud session + trust tokens (`auth_state.json`) | app data directory | Windows: DPAPI; macOS: encrypted with an installation key in Keychain |
| iCloud session cookies (`cookies.json`) | same | Windows: DPAPI; macOS: encrypted with an installation key in Keychain |
| Apple ID password | **not stored** by the desktop app | — |

The desktop app never writes your password anywhere; it clears any copy an
earlier version left in Windows Credential Manager on startup. The CLI stores
one only if you pass `--save-password`, and `forget-password` deletes it.

The protected session file is useless on its own: Windows requires the same
Windows account, while macOS requires the matching Keychain item. **Neither
platform fully isolates the data from other processes running as the same
user.** If you need a boundary that holds against same-user code, the session
has to be locked behind a passphrase that is never stored — open an issue if you
want that mode.

## Features

- **Real-time-ish notifications**: background polling + native system
  notifications for due reminders (no Apple push exists for Reminders, so
  this requires the process to be running).
- **Manual reordering**: rewrites the list's `ReminderIDs` field directly —
  not exposed by any other known third-party client.
- **Quick edits**: priority, flag, and moving a reminder to a different list,
  all from the command line.
- **Session persistence**: logs in once (Apple ID password + 2FA), then reuses
  the encrypted persisted session — no repeated password/2FA prompts.
- **Windows startup and taskbar guidance**: installed release builds register
  themselves to start for the current user at sign-in, and the first launch
  explains how to pin the app to the taskbar.
- **Local Task Plate recovery**: an in-progress, ordered focus plate (including
  its selected duration) survives a shutdown and resumes on this PC. It is not
  stored in iCloud or shared with other devices.

## Requirements

- Windows 10/11 x64 or Apple Silicon macOS
- Rust (stable toolchain)

macOS releases are built for Apple Silicon. Intel macOS is not currently a
release target.

## Building

```
cargo build --release
```

### No-admin Windows development setup

This checkout can be run without installing Node.js, Rust, or a C++ toolchain
system-wide. After the one-time local setup, use the launcher below; it calls
the project-local executables under `.tools` directly and does not rely on
your global `PATH`:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\run-gui.ps1
```

#### Installing Node.js locally on Windows

The launcher expects Node at `.tools\node\node.exe` and npm at
`.tools\node\npm.cmd`. A global Node installation is neither required nor
used. This keeps the development setup isolated from other projects on the
same PC.

1. Download the current Windows x64 **ZIP** archive from the official
   [Node.js download page](https://nodejs.org/en/download), rather than the
   MSI installer.
2. Extract the archive into `.tools\node` so this file exists:

   ```text
   .tools\node\node.exe
   ```

3. In PowerShell, verify the local tools:

   ```powershell
   .\.tools\node\node.exe --version
   .\.tools\node\npm.cmd --version
   ```

4. Run the launcher from the repository root:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\run-gui.ps1
   ```

The first launch runs `npm ci` in `gui\` and may take a few minutes while it
downloads frontend packages and compiles Rust dependencies. `.tools`,
`gui\node_modules`, and build output are ignored by Git.

The launcher starts Tauri in development mode and installs the locked frontend
dependencies on its first run. It uses bundled portable GCC-MinGW and LLVM
toolchains with a project-local Rust 1.91.1 toolchain, so it does not need an
administrator-installed MSVC toolchain. Its local tools are intentionally
ignored by Git.

The first build compiles the bundled `.proto` definitions (for Apple's
"topotext" CRDT text format) using a vendored `protoc`, so no separate
Protocol Buffers installation is required.

## Usage

```
reminder-proxy-client --apple-id you@example.com <command>
```

| Command | Description |
|---|---|
| `login` | Test the login flow end-to-end. |
| `lists` | List all reminder lists. |
| `list-reminders <list_id>` | List reminders in one list. |
| `create <list_id> <title>` | Create a reminder. |
| `set-priority <reminder_id> <priority> [--flagged]` | Set priority (0 none, 1 high, 5 medium, 9 low) and flag. |
| `move <reminder_id> <target_list_id>` | Move a reminder to a different list. |
| `reorder <list_id> <reminder_id>...` | Rewrite a list's manual sort order (full new order, space-separated). |
| `delete <reminder_id>` | Soft-delete a reminder. |
| `watch [--interval-secs <n>]` | Poll for due reminders and fire toast notifications (default: every 300s). |
| `test-notify` | Fire a test toast notification. Does not touch iCloud data. |

On first run you'll be prompted for your Apple ID password and a 2FA code
(sent to a trusted device). Subsequent runs reuse the persisted session
automatically.

**Reordering** takes the *complete* new order for a list — build it from the
current order returned by `lists`/`list-reminders`, don't hand-write it from
scratch.

## How it works

See [`proto/`](proto/) for Apple's CRDT text format definitions, and the
module docs in `src/` (`srp.rs`, `auth.rs`, `cloudkit.rs`, `reminders.rs`,
`crdt.rs`) for the reverse-engineered protocol details:

- Login uses the same `idmsa.apple.com` SRP6a + 2FA flow icloud.com's web
  frontend uses (not the GSA/anisette flow used by sideloading tools like
  AltServer — that's a different, unrelated Apple auth system).
- Reminders/list data lives in a CloudKit database (`ckdatabasews`
  webservice, container `com.apple.reminders`), reached via `/records/query`,
  `/records/lookup`, `/records/modify`, and `/changes/zone`.
- Reminder titles/notes are encoded as Apple's proprietary "topotext" CRDT
  document format (protobuf + zlib + base64) — plain strings are rejected.

## License

MIT — see [LICENSE](LICENSE).
