# Win Station: PS5-style game launcher for Windows 11

A controller-friendly game launcher for Windows 11: scans Steam, Epic and GOG, store browsing, performance overlay, per-game FPS limits, tray pop-up with the Xbox / PS button, and a download manager. Built with Electron.

## Run it
1. Install Node.js (LTS) from https://nodejs.org
2. In this folder, open **Command Prompt** (not PowerShell) and run:
   ```
   npm install
   npm start
   ```
3. To build a single portable exe: `npm run build` (run the terminal as Administrator the first time). The result is `dist\WinStation.exe`.

## What it does
- **Games tab**: a console-style home screen with a row of cover art. The background follows the selected game.
- **Clock and greeting** in the top-left corner: "Hello, <your name>" with a friendly line that changes every 5 minutes. Win Station asks for your name the first time it opens, and you can change it any time in **Settings → Your name**. The friendly lines are in `MESSAGES` at the top of `app.js`.
- **Automatic scanning** of Steam, Epic Games, GOG, any folders you add in Settings, and single `.exe` files you add by hand.
- **Store tab**: search Steam, browse specials, top sellers, new releases and this week's free Epic games. "Install with Steam" hands the download to your Steam client.
- **Performance overlay** and **FPS limiter** (see below).
- **System tray, start with Windows and pop-up** (see below).
- **Button glyphs that follow your input device**: the hint bar at the bottom shows keyboard keys while you use the keyboard or mouse, Xbox buttons (A, B, Y, LB, RB) after you touch an Xbox controller, and PlayStation buttons (✕, ○, △, L1, R1) after you touch a PlayStation controller.

## Downloads tab
A general download manager. Paste a direct link to a file (your own server, an indie game build, a mod, a tool) and press Enter or **Add download**.
- Uses 8 connections per file (like a download accelerator), so it is much faster on sites that limit each connection. Shows progress, speed and time left. **Pause** and **Resume** work for servers that support it, and an interrupted download comes back paused after a restart.
- Files go to `Downloads\Win Station Downloads` by default. Change it with **Choose folder…**.
- Finished archives (.zip, .7z, .rar, .tar and friends) can be **Extracted** into their own folder with Windows' built-in `tar`. Some .rar files need 7-Zip or WinRAR instead.
- **Add to library** adds the download folder to your game folders, so each extracted game folder shows up on the Games tab. **Delete archive** removes the archive after extracting.
- Installer files (.exe, .msi) are never run automatically. **Run installer…** asks you to confirm first.
- It only handles direct file links, and it does not log in to sites or work around download pages.
Only download files you have the right to use.

## Tray, start with Windows and pop-up
- Win Station lives in the **system tray**. Closing the window (X or Alt+F4) or pressing **Esc / B / ○** on the Games tab hides it there. Right-click the tray icon for Open, Performance overlay, Start with Windows and Quit. Left-click the icon to open or hide it.
- **Start with Windows** is on by default in the built exe (turn it off in Settings or the tray menu). It starts hidden in the tray at sign-in. It only applies to `WinStation.exe`, not to `npm start`.
- **Pop up with a button**, even over a running borderless or windowed game, with a slide-in animation:
  - Keyboard: **Ctrl+Alt+W** by default. Change it in Settings (Open Win Station shortcut).
  - Xbox controller: the **Xbox / Guide** button.
  - PlayStation controller: the **PS** button.
  - Press it again while Win Station is open to hide it.
- Launching a game hides Win Station automatically (Settings → Hide after launching a game).
- When you open it again it rescans for newly installed games if the last scan was more than two minutes ago.

### Controller button notes
- A small PowerShell helper (started with the app) watches the Xbox Guide button and Sony controllers. You can turn it off in Settings (Controller button opens Win Station). Settings shows whether each part started.
- **Xbox Game Bar** also uses the Guide button, and when it opens it takes the keyboard and controller focus, so Win Station shows but ignores input until you click it. Turn it off in Settings ("Xbox button also opens Windows Game Bar"), or in Windows Settings → Gaming → Xbox Game Bar → "Open Xbox Game Bar using this button on a controller".
- **Steam** also grabs the Guide and PS buttons when Steam Input is active (Steam Big Picture or its overlay opens). If that clashes, turn off Steam Input for your controller (Steam → Settings → Controller) or use the keyboard shortcut.
- **PlayStation controllers** are read over USB, or Bluetooth in the default mode. If another app (DS4Windows with HidHide, or Steam in some modes) takes over the controller, the PS button may not reach Win Station.
- Exclusive-fullscreen games can hide any window. Use borderless windowed mode.

## Performance overlay
Turn it on in **Settings → Performance overlay**, the tray menu, or press **Ctrl+Shift+F10** anywhere. Pick a corner with **Overlay position**.

It is a click-through window that stays on top, so it shows over borderless-windowed and windowed games. Games in true exclusive fullscreen can hide it.

| Reading | Where it comes from |
|---|---|
| CPU % and RAM | Windows, always available |
| GPU %, GPU temp, VRAM | `nvidia-smi` on NVIDIA cards; Windows counters on AMD/Intel (usage and VRAM only) |
| CPU temp | [LibreHardwareMonitor](https://github.com/LibreHardwareMonitor/LibreHardwareMonitor) running in the background (Windows does not expose CPU temperature otherwise). It also supplies GPU temp on AMD/Intel |
| FPS | RTSS (RivaTuner Statistics Server, installed with MSI Afterburner) must be running |

Anything that can't be read shows as N/A or `--`. When FPS or CPU temperature is missing, a small yellow note at the bottom of the overlay tells you why (RTSS not running, no game hooked yet, RTSS running as administrator, LibreHardwareMonitor not running, and so on).

Tips:
- Keep RTSS and LibreHardwareMonitor running in the tray. In LibreHardwareMonitor, enable *Options → Run On Windows Startup* and *Start Minimized*, and run it as administrator or it can't read CPU temperature.
- If the note says RTSS is running as administrator, right-click `WinStation.exe` and choose *Run as administrator*.
- FPS only appears for a game that RTSS has hooked (its own on-screen display shows up in that game).

## FPS limiter
Choose the limit from a list in **Settings → FPS limit** (Off, 30, 60, 75, 90, 120, 144, 165, 240) or pick **Custom number…** and type any value from 10 to 1000. Win Station writes the limit into RTSS's global profile. You need RTSS installed. Windows may show an administrator prompt, because RTSS lives in Program Files. Restart the game after changing the limit.

### FPS limit per game
Open a game's menu (Y / △ / O on the Games tab). Two entries control its FPS:
- **FPS limit mode** switches the game between the **Global limiter** (the main one in Settings) and its own **Saved profile**.
- **Profile FPS** sets the profile's value from a list (No limit, 30, 60, 75, 90, 120, 144, 165, 240) or **Custom number…** (10 to 1000).

Win Station remembers the profile even while the game is on the global limiter, so you can flip back and forth without retyping. The chosen limit is written to RTSS every time you launch the game from Win Station, so you can keep, say, 60 for story games and 144 for shooters without touching the main option.

Notes: if no limit is chosen, Win Station leaves a limit you set in RTSS itself alone. A chosen limit is written into RTSS's global profile at launch, so it stays in effect for other games until the next game you launch from Win Station. Windows asks for an administrator prompt when the limit changes, because RTSS lives in Program Files. Run **Settings → Allow FPS limit changes without admin prompts** once to stop that.

## Controls
| Action | Xbox | PlayStation | Keyboard |
|---|---|---|---|
| Move | D-pad / left stick | D-pad / left stick | Arrow keys |
| Select / Play | A | ✕ | Enter |
| Back / hide to tray | B | ○ | Esc |
| Options / Search | Y or Menu | △ or Options | O or / |
| Switch tab | LB / RB | L1 / R1 | Q / E or PageUp / PageDown |
| Open or hide Win Station | Xbox button | PS button | Ctrl+Alt+W |
| Fullscreen | | | F11 |
| Performance overlay | | | Ctrl+Shift+F10 |

Typing in the store search needs a keyboard (or Windows' on-screen keyboard: Win + Ctrl + O).

## Notes
- Play time is counted for games launched from Win Station, including Steam and Epic games, while Win Station is running (hidden in the tray is fine).
- Settings are saved in `%APPDATA%\Win Station\library.json`, with a backup in `library.json.bak`. If you used the earlier Playdeck version, your folders and play time are copied over on first launch.
- Store prices come from Steam in your region's currency; Steam reports amounts in minor units, so prices for some currencies may need checking.

## License
Win Station is free and open source software, released under the **GNU General Public License v3.0** (see `LICENSE`). Copyright (c) 2026 Khaled.

You may use, study, change and share it. If you share it, modified or not, you must keep the copyright notice and the license, and any modified version you distribute must also be released under the GPL-3.0 with its source code. There is no warranty.

## Contributing
Bug reports and pull requests are welcome on GitHub. Please keep changes focused and describe how you tested them (the Windows-only parts, such as the tray and controller helpers, can only be tested on Windows).

## Author

Created and maintained by [hotsh0t-ux](https://github.com/hotsh0t-ux).
