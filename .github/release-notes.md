## bunkr-download 1.2.0

Find duplicate files across folders, save directly into an existing library and keep downloads moving across multiple servers.

### Downloads

| File | What it is |
|---|---|
| `bunkr-download-1.2.0-portable.exe` | Desktop app for Windows 10/11 (x64). Nothing to install: download and run. |
| `bunkr-download-extension-v1.2.0.zip` | Chrome extension (beta) with the same app in a browser tab. |

**Windows SmartScreen:** the app is not code-signed yet, so Windows may show "Windows protected your PC" on the first launch. Click **More info → Run anyway**.

**Chrome extension:** unzip the file into a folder you keep, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick that folder. To update, replace the folder's contents and click the reload button on the extension card.

**CLI:** needs Node.js 20 or newer. Clone the repository, run `npm install`, then `node src/index.js --help`.

### What's new since v1.1.0

- **Check for duplicates across folders.** Turn on **Settings → Global duplicates** to search the destination and any extra folders you choose, including subfolders. Matching files stay where they are. The app caches fingerprints locally and reports estimated traffic savings.
- **Save files directly.** Skip the album subfolder and add files to the folder you picked. Each queued album remembers its own setting. Existing files are preserved and new files with the same name get a numbered suffix. With global checks enabled, a matching name alone won't cause a skip in this mode.
- **Keep more downloads running.** The downloader now uses up to two slots per storage server, with **Parallel** controlling the total across servers. It prepares up to two links ahead and refreshes signed links close to expiry.
- **Windows.** The desktop app has a new icon. After installing dependencies, you can also launch it from the source folder with `start.bat`.

### How duplicate checks work

The downloader can reuse an unchanged file with a known Bunkr ID and matching size. For other same-size candidates it compares the entire file up to 320 KiB, or five 64 KiB samples for larger files. **Differences between samples can go undetected.** If the size or samples cannot be verified, the download proceeds normally.

On the CLI, use `--flat` for direct saving and `--global-duplicates` to enable duplicate checks. Repeat `--duplicate-folder <path>` to include additional folders. Global checks require Node.js 22.13+ with SQLite.

See the [README](https://github.com/hongseoul/bunkr-download#readme) for the full feature list and usage guide.

Not affiliated with Bunkr. Download only content you own or are allowed to download.
