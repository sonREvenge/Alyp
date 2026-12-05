# Alyp

![Alyp dashboard showing the connected emulator and brawler queue](assets/dashboard.png)

A Brawl Stars bot for Android phones and emulators. Alyp reads the game screen over ADB and runs the vision models on your PC.

## Run on Windows

Download the [Windows ZIP](https://github.com/sonREvenge/Alyp/releases/latest/download/Alyp-windows-x64.zip), extract it and open `Alyp.exe`. The ZIP includes the app, vision models and ADB. Set `ALYP_ADB` only if you want to use another ADB executable.

1. Enable USB debugging on your phone or ADB in your emulator. Open Brawl Stars in landscape and choose an event.
2. In **Brawlers**, add a brawler and set a target. To bring Colt to 1,000 trophies, set **Trophies** to `1000` and leave **Matches** and **Wins** at `0`. Use matches or wins for Friendly Battle.
3. In **Dashboard**, select your device and click **Start**. **Automatic** reads the game mode from the lobby. A manual selection sets combat behavior for the whole queue. Profile edits apply the next time you start.

## Run on macOS 15 or later

Download the ZIP for [Apple Silicon](https://github.com/sonREvenge/Alyp/releases/latest/download/Alyp-macos-arm64.zip) or [Intel](https://github.com/sonREvenge/Alyp/releases/latest/download/Alyp-macos-x86_64.zip). Extract it, move **Alyp.app** to Applications and open it. Connect an Android phone with USB debugging enabled or start an Android emulator with ADB enabled. Accept the debugging prompt on the Android device, then select it in Alyp.

The app includes ADB, the engine and the vision models. The macOS downloads have an ad hoc signature and are not notarized by Apple. Gatekeeper may prompt on first launch.

## Usage

The Windows x64 build includes CUDA, DirectML and CPU inference. Leave **Inference device** on **Automatic**. On NVIDIA, Alyp tries CUDA when the driver and CUDA 12 / cuDNN 9 libraries are available. Otherwise it uses DirectML on a compatible NVIDIA, AMD or Intel GPU, with CPU fallback. **Debug** shows the active engine during a session.

- **Push all to** builds a queue from your player tag, API key and trophy target. Brawlers already at the target are skipped. Open the same account in the game.
- **History** shows match results and trophy changes. **Logs** shows session events. **Debug** shows the bot’s current view during a session.
- **Settings → Integrations** connects Discord or Telegram. Use `/alyp action:start` in Discord or `/start` in Telegram to start the current queue.
- **Settings → Data** opens your saved files. For a portable installation, create an `Alyp-data` folder next to `Alyp.exe` or `Alyp.app` before launch. Move that folder with the app to keep your profiles and match history.

## Build

Use Python 3.11+, a C++17 compiler and Node.js 24. From the repository root, with a Python virtual environment active, run

```sh
python -m pip install ".[discord]"
npm ci --prefix desktop
npm run setup --prefix desktop
npm run build --prefix desktop
alyp desktop
```

Run the desktop tests with `npm test --prefix desktop`.

To build the Windows ZIP, use Python 3.12 x64, Node.js 24, CMake and the Visual Studio C++ tools. Run `.\tools\package.ps1`. The output is `dist/Alyp-windows-x64.zip`.

On a Mac with Xcode Command Line Tools, CMake, Node.js 24 and Python 3.12, run `bash tools/package-macos.sh`. The ZIP in `dist/` targets the processor of the Mac running the build.

## Credits

Vision models by [AngelFireLA](https://github.com/AngelFireLA/BrawlStarsBotMaking). Brawler portraits and menu references from [PylaAI](https://github.com/PylaAI/PylaAI). Desktop UI components adapted from [T3 Code](https://github.com/pingdotgg/t3code).
