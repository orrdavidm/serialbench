# SerialBench

A simple, reliable serial terminal for Windows, macOS and Linux, built for
students working with microcontrollers, UART adapters and dev boards.

It covers the CoolTerm / Tera Term / Bray's Terminal essentials and leaves out
full terminal emulation:

| | |
|---|---|
| **Receive** | Every byte is shown, nothing is dropped. Text view (UTF-8 or ASCII) or hex dump view, and you can switch views or turn on timestamps after data has arrived. Control characters and invalid bytes are shown visibly instead of vanishing. |
| **Send text** | Type a line and press Enter, with a choice of line ending (none, LF, CR, CR+LF). Up/Down recalls history. *Hex* mode sends bytes like `48 65 6C 0D 0A` or `0x48,0x65`. |
| **Type in terminal** | Classic terminal mode: keystrokes go straight to the device, including Ctrl+C, arrow keys, Esc and Backspace. Useful for REPLs and menus. |
| **Send raw files** | *Send File…* or drag a file onto the window. The bytes are sent exactly as stored, with a progress bar and a Cancel button. Optional pauses after each chunk or line help slow devices. |
| **Port handling** | USB ports are listed with their product name and VID:PID, and the list refreshes when you plug something in. Settings: any baud rate, data bits, parity, stop bits, flow control, DTR/RTS toggles, CTS/DSR/CD/RI indicators, Break. **Auto-reconnect** when a board is unplugged or resets. |
| **Logging** | *Record* saves every received byte, unmodified, to a file. *Save view…* saves what's on screen, timestamps included. |
| **Multiple ports** | Ctrl/⌘+Shift+N opens another window, and each window has its own port. |

Clear error messages cover the common student problems: port busy (Arduino
Serial Monitor still open), no permission (Linux `dialout` group), device
unplugged.

## Installing

Download the installer for your system from the project's **Releases** page:

| System | File |
|---|---|
| Windows (most PCs) | `..._x64_en-US.msi` or `..._x64-setup.exe` |
| Windows on ARM | `..._arm64-setup.exe` |
| macOS (Intel or Apple Silicon) | `..._universal.dmg` |
| Linux x86-64 | `..._amd64.deb`, `...x86_64.rpm`, `..._amd64.AppImage` |
| Linux ARM64 (Raspberry Pi 4/5, ARM laptops) | `..._arm64.deb`, `...aarch64.rpm`, `..._aarch64.AppImage` |

- **Windows:** the installer isn't signed yet, so Windows may show "Windows protected your PC". Click **More info → Run anyway**. Most USB adapters work out of the box. Boards with CH340 or CP210x chips may need the vendor's driver.
- **macOS:** the app isn't signed yet, so macOS blocks it the first time you open it. Go to **System Settings → Privacy & Security**, scroll down, click **Open Anyway** and confirm. You only need to do this once.
- **Linux:** add yourself to the serial group once, then log out and back in:
  ```bash
  sudo usermod -aG dialout $USER
  ```

## Keyboard shortcuts

| | macOS | Windows / Linux |
|---|---|---|
| Clear terminal | ⌘K | Ctrl+K (Ctrl+Shift+K while typing in the terminal) |
| Bigger / smaller text | ⌘= / ⌘- | Ctrl+= / Ctrl+- |
| New window | ⌘N | Ctrl+Shift+N |

---

## For maintainers

### How it's built

- **[Tauri 2](https://tauri.app)** provides the app shell. It uses the system's
  web view, so installers are a few MB instead of the ~100 MB of an Electron app.
- **Rust backend** (`src-tauri/src/serial.rs`, about 500 lines) uses the
  [`serialport`](https://crates.io/crates/serialport) crate. It handles port
  listing, open/close, a reader thread per port, writes, file sending and capture.
- **Front end** (`ui/`) is plain HTML, CSS and JavaScript with **no build step and
  no npm dependencies**. Edit a file and reload.

```
ui/index.html, style.css, app.js     everything you see
src-tauri/src/serial.rs              serial port backend (Tauri commands)
src-tauri/src/lib.rs                 app setup, window handling
src-tauri/tauri.conf.json            app name, version, window, bundle settings
tools/fake_device.py                 virtual serial device for testing (macOS/Linux)
.github/workflows/build.yml          builds installers for all 3 platforms
```

**Data path:** the reader thread reads with a 10 ms timeout and batches bytes
(at most 16 ms or 32 KB per batch). It sends them to the UI as raw binary over
a Tauri `Channel`. The UI stores the last 4 MB of traffic and draws at most
once per animation frame, which keeps the display responsive at high baud rates
and lets you switch views after the fact. All writes go through one promise
chain in the UI and one mutex in Rust, so typed bytes and file chunks are never
reordered.

### Developing

Prerequisites: [Rust](https://rustup.rs) (the version is pinned in
`rust-toolchain.toml` and installed automatically), Node.js 18+, plus the
[Tauri system prerequisites](https://tauri.app/start/prerequisites/) for your
OS. On Linux that also means `libudev-dev`.

```bash
npm install
```

```bash
npm run dev
```

```bash
npm run build
```

`npm run dev` runs the app with live Rust rebuilds. For UI-only changes, press
Ctrl/⌘+R in the window to reload. `npm run build` makes an installer for the
current OS in `src-tauri/target/release/bundle/`.

**Testing without hardware (macOS/Linux):**

```bash
python3 tools/fake_device.py --upper --tick 1 --save received.bin
```

The script prints a path like `/dev/ttys003`. In SerialBench, choose **Other
(type a path)…**, enter that path, and connect. The fake device sends a line
every second, echoes what you send in uppercase, and saves received bytes so
you can `cmp` them against a sent file.

### Releasing

Bump `version` in `src-tauri/tauri.conf.json` and `package.json`, then push a
tag:

```bash
git tag v0.2.0 && git push origin v0.2.0
```

The **Build installers** workflow builds all targets (macOS universal, Windows
x64/ARM64, Linux x64/ARM64) and attaches them to a *draft* release. Check it
over, then click **Publish**. To build without releasing, use **Actions → Build
installers → Run workflow** and download the installers from the run's
Artifacts.

The **CI** workflow runs `cargo fmt`, `clippy` and a JS syntax check on
Windows, macOS and Linux for every push and pull request.

## License

MIT. See [LICENSE](LICENSE).
