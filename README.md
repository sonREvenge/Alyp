# Alyp

![Alyp dashboard with a brawler queue](assets/dashboard.png)

Alyp plays Brawl Stars on an Android phone or emulator. Pick your brawlers, set a target for each one, and start the queue from your computer.

## Download

[Windows x64](https://github.com/sonREvenge/Alyp/releases/latest/download/Alyp-windows-x64.zip) · [Mac with Apple silicon](https://github.com/sonREvenge/Alyp/releases/latest/download/Alyp-macos-arm64.zip) · [Mac with Intel](https://github.com/sonREvenge/Alyp/releases/latest/download/Alyp-macos-x86_64.zip)

On Windows, extract the entire ZIP into a new folder and run `Alyp.exe` from there. Keep `_internal` next to the executable. On macOS 15 or later, extract the ZIP and move `Alyp.app` to Applications. Both include Python, OpenCV, ADB and the vision models.

## First session

1. Connect your phone by USB with USB debugging enabled, or turn on ADB in your emulator. Accept the debugging prompt if it appears.
2. Open Brawl Stars in landscape and choose an event.
3. In **Brawlers**, add a brawler and set a goal. To reach 1,000 trophies, enter `1000` under **Trophies** and leave **Matches** and **Wins** at `0`.
4. On the **Dashboard**, select your device and click **Start**.

If Alyp and your emulator compete for resources, open **Settings → Device & performance**, choose **Power saver**, and click **Save**. The next session uses fewer CPU threads and checks the game less often.

In **Playstyles**, choose a default for the queue. Load your roster with your player tag and Brawl Stars API key to give individual brawlers their own styles. Choose **Default** again to make a brawler follow the queue setting.

## Credits

Vision models by [AngelFireLA](https://github.com/AngelFireLA/BrawlStarsBotMaking). Brawler portraits and menu images from [PylaAI](https://github.com/PylaAI/PylaAI). Desktop UI adapted from [T3 Code](https://github.com/pingdotgg/t3code).
