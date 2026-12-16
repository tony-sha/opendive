# OpenDive Homebrew Cask

This directory contains the official Homebrew Cask formula for **OpenDive** (`OpenDive.app`, Apple Silicon / macOS Sonoma+).

## Local Installation (From This Repo)

```bash
brew install --cask ./packaging/homebrew/opendive.rb
```

If Gatekeeper blocks first launch on ad-hoc signed release builds, remove the quarantine attribute:

```bash
xattr -cr /Applications/OpenDive.app
```

To uninstall completely (including persisted `state.json`, SQLite history, and preferences):

```bash
brew uninstall --cask --zap opendive
```

## Publishing a Homebrew Tap

1. Create a GitHub repository named `homebrew-tap` (for example `tony-sha/homebrew-tap`).
2. Copy `packaging/homebrew/opendive.rb` into `Casks/opendive.rb` in that repository.
3. After building a release DMG with `npm run mac:dmg`, compute its SHA-256 checksum and replace `sha256 :no_check` in `Casks/opendive.rb`:

   ```bash
   shasum -a 256 native/macos/build/OpenDive-v0.1.1-arm64.dmg
   ```

4. Users can then install directly from the tap:

   ```bash
   brew tap tony-sha/tap
   brew install --cask opendive
   ```

5. Upgrade checks are automated via the Cask `livecheck` block (`strategy :github_latest`):

   ```bash
   brew livecheck --cask opendive
   ```
