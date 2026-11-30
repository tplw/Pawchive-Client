cask "pawchive" do
  version "1.0.8"
  sha256 "dd7aadf22e8e8aea4e2e96071e04911c96cfe7572369e99a8b44da304f05f111"

  url "https://github.com/tplw/Pawchive-Client/releases/download/v#{version}/Pawchive_#{version}_universal.dmg"
  name "Pawchive"
  desc "Native client for the Pawchive archive"
  homepage "https://github.com/tplw/Pawchive-Client"

  livecheck do
    url "https://github.com/tplw/Pawchive-Client/releases/latest"
    strategy :github_latest
  end

  depends_on macos: :big_sur

  app "Pawchive.app"

  zap trash: [
    "~/Library/Application Support/pw.pawchive.client",
    "~/Library/Caches/pw.pawchive.client",
    "~/Library/Saved Application State/pw.pawchive.client.savedState",
    "~/Library/WebKit/pw.pawchive.client",
  ]
end
