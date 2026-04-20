# frozen_string_literal: true

module Ahoy
  class Event < AnalyticsRecord
    # == Data Documentation ==
    # An analytics event (pageview, custom event) tied to a Visit. Recorded
    # via Ahoy::Tracker#track. Lives in the analytics database. See
    # docs/schema/analytics.md for the full event-name catalogue and the
    # cross-database association caveats.
    #
    # == Key Columns ==
    # visit_id: bigint FK → Ahoy::Visit (same DB).
    # user_id: bigint. Primary-DB User reference. Nil for anonymous. No FK (cross-DB).
    # newsroom_id: bigint. Primary-DB Newsroom reference. No FK (cross-DB).
    # name: String. Event name (e.g. "$view", "post_view"). Indexed with time.
    # properties: JSONB. Per-event payload. Schema varies by name (see docs/schema/analytics.md).
    # time: Timestamp. When the event was recorded.
    #
    # == Quirks ==
    # - Lives in the analytics DB. JOINs to User/Newsroom (primary DB) do NOT work.
    # - properties has a GIN index (jsonb_path_ops) — prefer @> containment queries.
    # - .user and .newsroom load via separate connections — N+1-prone. Bulk-preload by collecting IDs.
    # - Includes Ahoy::QueryMethods for the gem's standard query helpers.
    #
    # == Non-Standard FKs ==
    # user_id → User (primary DB, no FK constraint)
    # newsroom_id → Newsroom (primary DB, no FK constraint)
    self.table_name = "ahoy_events"

    include Ahoy::QueryMethods

    belongs_to :visit, class_name: "Ahoy::Visit"
    belongs_to :user, optional: true
    belongs_to :newsroom, optional: true
  end
end
