cask "opendive" do
  version "1.0.2"
  sha256 "34630d838560dfd552f83fdaca24160c7e79ed0696f3b5a9346011dd1817b32d"

  url "https://github.com/tony-sha/opendive/releases/download/v#{version}/OpenDive-v#{version}-arm64.dmg"
  name "OpenDive"
  desc "Native macOS computer-use MCP server and real-time desktop agent"
  homepage "https://github.com/tony-sha/opendive"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: :sonoma

  app "OpenDive.app"
  binary "#{appdir}/OpenDive.app/Contents/Helpers/opendive-mcp"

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

    This cask also exposes the `opendive-mcp` stdio MCP server binary in your PATH.
    On first use, grant Screen Recording and Accessibility permissions in
    System Settings -> Privacy & Security to OpenDive.app (and to your MCP host app
    such as Claude Desktop, Cursor, or Terminal), then restart the host app so macOS
    refreshes its permission cache.
  EOS
end
