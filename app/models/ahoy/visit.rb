# frozen_string_literal: true

module Ahoy
  class Visit < AnalyticsRecord
    # == Data Documentation ==
    # A single browsing session. One row per visitor per visit window
    # (Ahoy default: 4 hours of inactivity opens a new visit). Created by
    # Ahoy::Tracker on first request in the window. Lives in the analytics
    # database (separate logical DB from the primary). See docs/schema/analytics.md
    # for full column reference.
    #
    # == Key Columns ==
    # visit_token: String. Unique per-visit cookie token (unique index).
    # visitor_token: String. Persistent across visits for the same browser.
    # user_id: bigint. Primary-DB User reference. Nil for anonymous. No FK (cross-DB).
    # newsroom_id: bigint. Primary-DB Newsroom reference. Set from current_outlet at visit creation. No FK (cross-DB).
    # ip: String. Last octet zeroed (Ahoy.mask_ips = true).
    # landing_page: Text. First URL visited. Magic-link tokens scrubbed before storage (see config/initializers/ahoy.rb).
    # referrer / referring_domain: Text/String. Full referrer URL + parsed domain.
    # browser / os / device_type: String. Parsed from user_agent.
    # country / region / city / latitude / longitude: GeoIP from MaxMind. City accuracy degraded by IP masking.
    # utm_source / utm_medium / utm_term / utm_content / utm_campaign: String. Parsed from landing page query string.
    # started_at: Timestamp. Visit start.
    #
    # == Quirks ==
    # - Lives in the analytics DB. JOINs to User/Newsroom (primary DB) do NOT work.
    # - .user and .newsroom load via separate connections — N+1-prone. Bulk-preload by collecting IDs.
    # - Bot filtering is on by default — visit counts are already de-botted.
    # - IPs are masked (/24) so city-level GeoIP is approximate.
    #
    # == Non-Standard FKs ==
    # user_id → User (primary DB, no FK constraint)
    # newsroom_id → Newsroom (primary DB, no FK constraint)
    self.table_name = "ahoy_visits"

    has_many :events, class_name: "Ahoy::Event"

    belongs_to :user, optional: true
    belongs_to :newsroom, optional: true
  end
end
