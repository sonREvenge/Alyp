# Alyp

![Alyp dashboard](assets/dashboard.png)

Alyp plays Brawl Stars on an Android phone or emulator. Pick your brawlers and set a trophy, win or match goal for each one. Alyp moves on to the next brawler when it reaches the goal.

## Download

[Windows x64](https://github.com/sonREvenge/Alyp/releases/latest/download/Alyp-windows-x64.zip) · [Mac (Apple silicon)](https://github.com/sonREvenge/Alyp/releases/latest/download/Alyp-macos-arm64.zip) · [Mac (Intel)](https://github.com/sonREvenge/Alyp/releases/latest/download/Alyp-macos-x86_64.zip)

On Windows, extract the ZIP and run `Alyp.exe`. On macOS 15 or later, move `Alyp.app` to Applications.

## Usage

1. Enable USB debugging on your phone and connect it to your computer, or enable ADB in your emulator.
2. Open Brawl Stars in landscape and choose an event.
3. Add your brawlers and goals in **Brawlers**.
4. Select your device on the **Dashboard** and click **Start**.

## Build

Requires Rust, Node.js 24 and CMake. On Windows, install the Visual Studio C++ Build Tools and MSYS2 with `mingw-w64-ucrt-x86_64-gcc` and `mingw-w64-ucrt-x86_64-zlib`. On Mac, install Xcode Command Line Tools and NASM.

```sh
npm ci --prefix desktop
cargo xtask dev
```

[Discord](https://discord.gg/ZksZaUeDbW) · [Releases](https://github.com/sonREvenge/Alyp/releases) · [Credits](tools/bundle/NOTICE.txt)
