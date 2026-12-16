cask "opendive" do
  version "0.3.0"
  sha256 "e9488e6464ca8e6b9c523eec5905fd0f6e3ee74582d3482ae39cfff810c1759d"

  url "https://github.com/tony-sha/opendive/releases/download/v#{version}/OpenDive-v#{version}-arm64.dmg"
  name "OpenDive"
  desc "Cross-platform real-time computer-use and Inkwash desktop agent"
  homepage "https://github.com/tony-sha/opendive"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: ">= :sonoma"

  app "OpenDive.app"

  zap trash: [
    "~/Library/Application Support/OpenDive",
    "~/Library/Caches/oss.opendive.app",
    "~/Library/Logs/OpenDive",
    "~/Library/Preferences/oss.opendive.app.plist",
    "~/.opendive",
  ]

  caveats <<~EOS
    If macOS Gatekeeper reports that OpenDive.app is damaged or from an unidentified developer,
    clear the quarantine attribute before launching:

      xattr -cr /Applications/OpenDive.app

    On first launch, grant Accessibility, Screen Recording, and Microphone permissions
    in System Settings -> Privacy & Security so OpenDive can inspect and control your desktop.
  EOS
end
