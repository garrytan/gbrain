class RepointAwardNomineePhotosToReplitCurated < ActiveRecord::Migration[8.0]
  # The Replit prototype shipped real curated photos for every nominee
  # (e.g. /gina-mcdonald.png at civic-impact-ballot.replit.app). The first
  # backfill missed them — it interpreted the leading `/` paths as Replit-
  # local placeholders and substituted Google favicons + unavatar handles.
  # This migration repoints every nominee at the Replit-curated photo,
  # now downloaded to public/awards/2026/ with matching extensions.
  PHOTO_MAP = {
    "ad-1"      => "/awards/2026/ad-1.png",
    "ad-2"      => "/awards/2026/ad-2.png",
    "ad-3"      => "/awards/2026/ad-3.png",
    "ad-4"      => "/awards/2026/ad-4.png",
    "cnl-1"     => "/awards/2026/cnl-1.svg",
    "cnl-2"     => "/awards/2026/cnl-2.jpg",
    "cnl-3"     => "/awards/2026/cnl-3.jpg",
    "creator-1" => "/awards/2026/creator-1.png",
    "creator-2" => "/awards/2026/creator-2.png",
    "creator-3" => "/awards/2026/creator-3.png",
    "inv-1"     => "/awards/2026/inv-1.jpg",
    "inv-2"     => "/awards/2026/inv-2.png",
    "inv-3"     => "/awards/2026/inv-3.jpg",
    "org-1"     => "/awards/2026/org-1.png",
    "org-2"     => "/awards/2026/org-2.png",
    "org-3"     => "/awards/2026/org-3.png",
    "pnl-1"     => "/awards/2026/pnl-1.jpg",
    "pnl-2"     => "/awards/2026/pnl-2.jpg",
    "pnl-3"     => "/awards/2026/pnl-3.jpg",
    "tech-1"    => "/awards/2026/tech-1.png",
    "tech-2"    => "/awards/2026/tech-2.png",
    "tech-3"    => "/awards/2026/tech-3.png",
    "voice-1"   => "/awards/2026/voice-1.jpg",
    "voice-2"   => "/awards/2026/voice-2.png",
    "voice-3"   => "/awards/2026/voice-3.jpg",
    "x-1"       => "/awards/2026/x-1.jpg",
    "x-2"       => "/awards/2026/x-2.jpg",
    "x-3"       => "/awards/2026/x-3.jpg",
    "yt-1"      => "/awards/2026/yt-1.jpg",
    "yt-2"      => "/awards/2026/yt-2.jpg",
    "yt-3"      => "/awards/2026/yt-3.jpg"
  }.freeze

  def up
    PHOTO_MAP.each do |slug, url|
      AwardNominee.where(slug: slug).update_all(photo_source_url: url)
    end
  end

  def down
    # No-op; previous URLs were a mix of Google favicons and unavatar URLs
    # not worth restoring.
  end
end
