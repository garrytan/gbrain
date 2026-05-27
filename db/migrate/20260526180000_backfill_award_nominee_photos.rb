class BackfillAwardNomineePhotos < ActiveRecord::Migration[8.0]
  # Maps nominee slug → photo URL. Photos are downloaded to public/awards/2026/
  # (CloudFront fronts /public in prod). Sources used:
  # - Twitter avatars via unavatar.io for active X users
  # - Google's favicon service (sz=128) for organizations/publications
  # - Our existing CloudFront-hosted Person photos for politicians already in
  #   the database (Patrick Wolff, Xavier Becerra)
  # Two slugs intentionally have no file (x-1 Kane, x-3 Erica Sandberg) —
  # unavatar.io rate-limited at download time. The view falls back to an
  # initials placeholder via the ballot Stimulus controller's photoErrored
  # handler. Admin can upload a curated Active Storage photo to override.
  PHOTO_MAP = {
    "voice-1"   => "/awards/2026/voice-1.jpg",   # Brooke Jenkins (Twitter)
    "voice-2"   => "/awards/2026/voice-2.png",   # Carl Chan (Oakland Chinatown Chamber logo)
    "voice-3"   => "/awards/2026/voice-3.jpg",   # Mike Madrid (Twitter)
    "org-1"     => "/awards/2026/org-1.png",     # Mothers Against Drug Deaths logo
    "org-2"     => "/awards/2026/org-2.png",     # United Playaz logo
    "org-3"     => "/awards/2026/org-3.png",     # CA YIMBY logo
    "ad-1"      => "/awards/2026/ad-1.jpg",      # Patrick Wolff (DB photo)
    "ad-2"      => "/awards/2026/ad-2.jpg",      # Spencer Pratt (Twitter)
    "ad-3"      => "/awards/2026/ad-3.jpg",      # Xavier Becerra (DB photo)
    "ad-4"      => "/awards/2026/ad-4.jpg",      # Charles Curran (Twitter)
    "creator-1" => "/awards/2026/creator-1.jpg", # Curran/Sonoiki/Menace (Twitter)
    "creator-2" => "/awards/2026/creator-2.jpg", # JJ Smith (Twitter)
    "creator-3" => "/awards/2026/creator-3.png", # Fight Agency logo
    "tech-1"    => "/awards/2026/tech-1.png",    # Anthropic logo
    "tech-2"    => "/awards/2026/tech-2.png",    # Vote.org logo
    "tech-3"    => "/awards/2026/tech-3.png",    # CalMatters logo
    "cnl-1"     => "/awards/2026/cnl-1.png",     # Wind Newspaper logo
    "cnl-2"     => "/awards/2026/cnl-2.png",     # LA Material logo
    "cnl-3"     => "/awards/2026/cnl-3.png",     # Fresnoland logo
    "pnl-1"     => "/awards/2026/pnl-1.png",     # David Crane (Substack favicon)
    "pnl-2"     => "/awards/2026/pnl-2.png",     # SF Standard logo
    "pnl-3"     => "/awards/2026/pnl-3.png",     # POLITICO logo
    # x-1 Kane — no avatar (unavatar rate limit at download), initials shown
    "x-2"       => "/awards/2026/x-2.jpg",       # Rob Pyers (Twitter)
    # x-3 Erica Sandberg — no avatar (unavatar rate limit at download), initials shown
    "yt-1"      => "/awards/2026/yt-1.jpg",      # All-In Podcast (YouTube)
    "yt-2"      => "/awards/2026/yt-2.jpg",      # MeidasTouch (YouTube)
    "yt-3"      => "/awards/2026/yt-3.jpg",      # This Is Gavin Newsom (YouTube)
    "inv-1"     => "/awards/2026/inv-1.png",     # Voice of SF favicon
    "inv-2"     => "/awards/2026/inv-2.png",     # SF Chronicle logo
    "inv-3"     => "/awards/2026/inv-3.png"      # KCRA logo (Ashley Zavala's outlet)
  }.freeze

  def up
    PHOTO_MAP.each do |slug, url|
      AwardNominee.where(slug: slug).update_all(photo_source_url: url)
    end
  end

  def down
    # No-op; previous URLs were Replit-local paths and not worth restoring.
  end
end
