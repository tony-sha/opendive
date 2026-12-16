# OpenDive Homebrew Cask

This directory contains the Homebrew Cask definition for **OpenDive** (`OpenDive.app`, Apple Silicon / macOS Sonoma+).
The published tap lives at [`tony-sha/homebrew-tap`](https://github.com/tony-sha/homebrew-tap).

## Install via Official Homebrew Tap

```bash
brew tap tony-sha/tap
brew install --cask opendive
```

If Gatekeeper blocks first launch on locally-signed release builds, remove the quarantine attribute:

```bash
xattr -cr /Applications/OpenDive.app
```

To uninstall completely (including persisted `state.json`, SQLite history, and preferences):

```bash
brew uninstall --cask --zap opendive
```

## Updating `tony-sha/homebrew-tap` on Release

1. After building a release DMG with `npm run mac:dmg`, compute its SHA-256 checksum and update `version` and `sha256` in both `packaging/homebrew/opendive.rb` and `Casks/opendive.rb` in `tony-sha/homebrew-tap`:

   ```bash
   shasum -a 256 native/macos/build/OpenDive-v0.2.0-arm64.dmg
   ```

2. Verify the tap formula and livecheck:

   ```bash
   brew info --cask tony-sha/tap/opendive
   brew livecheck --cask tony-sha/tap/opendive
   ```
