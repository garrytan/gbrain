require "test_helper"

class EventTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
  end

  # ─── Validations ────────────────────────────────────────────

  test "requires name" do
    @event.name = nil
    refute @event.valid?
  end

  test "name must be unique" do
    duplicate = Event.new(name: @event.name)
    refute duplicate.valid?
    assert_includes duplicate.errors[:name], "has already been taken"
  end

  # ─── at_capacity? ───────────────────────────────────────────

  test "at_capacity? returns false when no capacity set" do
    @event.capacity = nil
    refute @event.at_capacity?
  end

  test "at_capacity? returns false when under capacity" do
    @event.capacity = 1000
    refute @event.at_capacity?
  end

  test "at_capacity? returns true when at capacity" do
    @event.capacity = 0
    assert @event.at_capacity?
  end

  test "at_capacity? counts pending_review seats toward capacity" do
    # Clear fixtures so we control the exact invitation state.
    @event.event_invitations.delete_all
    @event.update!(capacity: 2)

    # 1 confirmed seat, 1 pending-review seat = 2 total → at capacity.
    EventInvitation.create!(event: @event, user: users(:verified_user),
                            status: "confirmed", confirmed_at: Time.current, seats: 1)
    EventInvitation.create!(event: @event, user: users(:admin_user),
                            status: "awaiting_reply", needs_review: true,
                            review_reason: "non_member", seats: 1)

    assert @event.at_capacity?, "event should be at capacity when confirmed + pending_review seats meet capacity"
  end

  test "at_capacity? is not triggered by declined review rows" do
    @event.event_invitations.delete_all
    @event.update!(capacity: 2)

    EventInvitation.create!(event: @event, user: users(:verified_user),
                            status: "confirmed", confirmed_at: Time.current, seats: 1)
    # Declined review rows free their seats — declining clears needs_review.
    EventInvitation.create!(event: @event, user: users(:admin_user),
                            status: "declined", declined_at: Time.current, seats: 1,
                            needs_review: false)

    refute @event.at_capacity?, "declined rows should not count toward capacity"
  end

  test "pending_review_count sums seats across needs_review invitations" do
    @event.event_invitations.delete_all
    EventInvitation.create!(event: @event, user: users(:verified_user),
                            status: "awaiting_reply", needs_review: true,
                            review_reason: "shadow_user", seats: 2)
    EventInvitation.create!(event: @event, user: users(:admin_user),
                            status: "awaiting_reply", needs_review: true,
                            review_reason: "non_member", seats: 1)

    assert_equal 3, @event.pending_review_count
  end

  test "pending_review_count excludes confirmed rows so capacity doesn't double-count" do
    # Regression for Greptile P1: a confirmed member's repeat-purchase flags
    # their existing CONFIRMED invitation (status stays confirmed,
    # needs_review flips true). If pending_review_count summed raw
    # needs_review, those seats would be counted twice — once in
    # confirmed_count and again here — and at_capacity? would trigger on
    # a near-full event even when real spare capacity remained.
    @event.event_invitations.delete_all
    @event.update!(capacity: 3)

    # Confirmed member invitation that's been re-flagged by a repeat purchase.
    EventInvitation.create!(
      event: @event, user: users(:verified_user),
      status: "confirmed", confirmed_at: Time.current,
      seats: 1, needs_review: true, review_reason: "repeat_purchase"
    )
    # A real pending-review seat (non_member awaiting an admin decision).
    EventInvitation.create!(
      event: @event, user: users(:admin_user),
      status: "awaiting_reply", needs_review: true,
      review_reason: "non_member", seats: 1
    )

    assert_equal 1, @event.confirmed_count
    assert_equal 1, @event.pending_review_count,
                 "confirmed rows must not also count as pending_review"
    refute @event.at_capacity?,
           "1 confirmed + 1 pending_review = 2/3, event should NOT be at capacity"
  end

  test "confirmed_count sums seats, not rows" do
    @event.event_invitations.delete_all
    EventInvitation.create!(event: @event, user: users(:verified_user),
                            status: "confirmed", confirmed_at: Time.current, seats: 3)

    assert_equal 3, @event.confirmed_count
  end

  # ─── Validations (score_threshold) ─────────────────────────

  test "score_threshold must be in -100..100" do
    @event.score_threshold = 101
    refute @event.valid?

    @event.score_threshold = -101
    refute @event.valid?

    @event.score_threshold = 50
    assert @event.valid?
  end

  test "score_threshold allows nil" do
    @event.score_threshold = nil
    assert @event.valid?
  end

  # ─── auto_invite_eligible_users ─────────────────────────────

  test "auto_invite_eligible_users returns none without score_threshold" do
    @event.score_threshold = nil
    assert_equal User.none, @event.auto_invite_eligible_users
  end

  test "auto_invite_eligible_users queries with score threshold" do
    @event.score_threshold = 50
    result = @event.auto_invite_eligible_users
    # Just verify it returns an ActiveRecord relation (doesn't crash)
    assert_respond_to result, :to_a
  end

  # ─── formatted_date ───────────────────────────────────────

  test "formatted_date returns nil when event_date is nil" do
    @event.event_date = nil
    assert_nil @event.formatted_date
  end

  test "formatted_date omits time when time_tbd" do
    @event.event_date = ActiveSupport::TimeZone[Event::TIMEZONE].parse("2026-04-27 00:00")
    @event.time_tbd = true
    assert_equal "Monday, April 27, 2026", @event.formatted_date
  end

  test "formatted_date includes time when not time_tbd" do
    @event.event_date = ActiveSupport::TimeZone[Event::TIMEZONE].parse("2026-04-27 18:30")
    @event.time_tbd = false
    assert_equal "Monday, April 27, 2026 at 6:30 PM", @event.formatted_date
  end

  test "formatted_date renders in Pacific Time regardless of app Time.zone" do
    # Store a UTC timestamp that represents midnight Pacific on April 27.
    # 00:00 PDT = 07:00 UTC.
    @event.event_date = Time.utc(2026, 4, 27, 7, 0, 0)
    @event.time_tbd = true

    Time.use_zone("UTC") do
      assert_equal "Monday, April 27, 2026", @event.formatted_date
    end
    Time.use_zone("Eastern Time (US & Canada)") do
      assert_equal "Monday, April 27, 2026", @event.formatted_date
    end
  end

  test "formatted_date with time renders in Pacific Time regardless of app Time.zone" do
    # 6:30 PM PDT on April 27 = 01:30 UTC on April 28.
    @event.event_date = Time.utc(2026, 4, 28, 1, 30, 0)
    @event.time_tbd = false

    Time.use_zone("UTC") do
      assert_equal "Monday, April 27, 2026 at 6:30 PM", @event.formatted_date
    end
  end

  # ─── has_confirmed_time? ──────────────────────────────────

  test "has_confirmed_time? false when event_date nil" do
    @event.event_date = nil
    refute @event.has_confirmed_time?
  end

  test "has_confirmed_time? false when time_tbd" do
    @event.event_date = Time.zone.now
    @event.time_tbd = true
    refute @event.has_confirmed_time?
  end

  test "has_confirmed_time? true when event_date set and not time_tbd" do
    @event.event_date = Time.zone.now
    @event.time_tbd = false
    assert @event.has_confirmed_time?
  end

  # ─── has_confirmed_location? ──────────────────────────────

  test "has_confirmed_location? false when location nil" do
    @event.location = nil
    refute @event.has_confirmed_location?
  end

  test "has_confirmed_location? false when location present but not confirmed" do
    @event.location = "San Francisco"
    @event.location_confirmed = false
    refute @event.has_confirmed_location?
  end

  test "has_confirmed_location? true when location present and confirmed" do
    @event.location = "The Pearl, 601 19th St, San Francisco"
    @event.location_confirmed = true
    assert @event.has_confirmed_location?
  end

  # ─── ready_for_invite_emails? ─────────────────────────────

  test "ready_for_invite_emails? requires both confirmed time and location" do
    @event.event_date = Time.zone.now
    @event.time_tbd = false
    @event.location = "The Pearl, 601 19th St, San Francisco"
    @event.location_confirmed = true
    assert @event.ready_for_invite_emails?
  end

  test "ready_for_invite_emails? false when time_tbd" do
    @event.event_date = Time.zone.now
    @event.time_tbd = true
    @event.location = "The Pearl"
    @event.location_confirmed = true
    refute @event.ready_for_invite_emails?
  end

  test "ready_for_invite_emails? false when location not confirmed" do
    @event.event_date = Time.zone.now
    @event.time_tbd = false
    @event.location = "San Francisco"
    @event.location_confirmed = false
    refute @event.ready_for_invite_emails?
  end

  # ─── Virtual attribute date/time combining ────────────────
  #
  # These tests verify that admin input is interpreted as Pacific Time.
  # If the admin enters "2026-04-27 at 18:30", the stored moment should
  # represent 6:30 PM in Los Angeles, NOT 6:30 PM UTC.

  test "virtual attrs combine date and time into event_date in Pacific Time" do
    event = Event.new(name: "Test")
    event.event_date_date = "2026-04-27"
    event.event_time = "18:30"
    event.valid?
    assert_equal false, event.time_tbd
    pt = event.event_date.in_time_zone(Event::TIMEZONE)
    assert_equal 2026, pt.year
    assert_equal 4, pt.month
    assert_equal 27, pt.day
    assert_equal 18, pt.hour
    assert_equal 30, pt.min
  end

  test "virtual attrs set time_tbd when time is blank" do
    event = Event.new(name: "Test TBD")
    event.event_date_date = "2026-04-27"
    event.event_time = ""
    event.valid?
    assert_equal true, event.time_tbd
    pt = event.event_date.in_time_zone(Event::TIMEZONE)
    assert_equal 27, pt.day
    assert_equal 0, pt.hour
  end

  test "editing TBD event to add time flips time_tbd to false" do
    event = Event.create!(
      name: "Flip Test",
      event_date: ActiveSupport::TimeZone[Event::TIMEZONE].parse("2026-04-27 00:00"),
      time_tbd: true
    )
    event.event_date_date = "2026-04-27"
    event.event_time = "19:00"
    event.valid?
    assert_equal false, event.time_tbd
    assert_equal 19, event.event_date.in_time_zone(Event::TIMEZONE).hour
  end

  test "round-trip: admin enters Pacific wall clock, formatted_date reads it back unchanged" do
    event = Event.new(name: "Round Trip")
    event.event_date_date = "2026-04-27"
    event.event_time = "18:30"
    event.valid?
    assert_equal "Monday, April 27, 2026 at 6:30 PM", event.formatted_date
  end

  test "round-trip TBD: admin enters date only, formatted_date reads date back unchanged" do
    event = Event.new(name: "Round Trip TBD")
    event.event_date_date = "2026-04-27"
    event.event_time = ""
    event.valid?
    assert_equal "Monday, April 27, 2026", event.formatted_date
  end

  # ─── Event#tier_for ─────────────────────────────────────────────────────

  test "tier_for returns the matching tier hash" do
    event = ticketed_event_with_tiers
    tier = event.tier_for(10000)
    assert_equal "Reserved Seat (GA)", tier["name"]
    assert_equal 10000, tier["amount_cents"]
  end

  test "tier_for returns nil for an unknown amount" do
    event = ticketed_event_with_tiers
    assert_nil event.tier_for(7500)
  end

  test "tier_for returns nil for nil input" do
    event = ticketed_event_with_tiers
    assert_nil event.tier_for(nil)
  end

  test "tier_for returns nil when ticket_tiers is empty" do
    event = Event.create!(
      name: "Tier Empty",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/tier-empty"
    )
    assert_nil event.tier_for(10000)
  end

  test "tier_for still matches after a DB round-trip" do
    event = Event.create!(
      name: "Tier String Coerce",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/tier-coerce",
      ticket_tiers: [{ "name" => "GA", "amount_cents" => 5000 }]
    )
    event.reload
    assert_equal "GA", event.tier_for(5000)["name"]
  end

  # ─── derive_actblue_form_slug ───────────────────────────────────────────

  test "derive_actblue_form_slug populates slug from URL on save" do
    event = Event.create!(
      name: "Slug Derive",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/slug-derive-test"
    )
    assert_equal "slug-derive-test", event.actblue_form_slug
  end

  test "derive_actblue_form_slug handles trailing slash" do
    event = Event.new(
      name: "Slug Trailing",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/slug-trailing/"
    )
    event.valid?
    assert_equal "slug-trailing", event.actblue_form_slug
  end

  test "derive_actblue_form_slug sets slug to nil when URL is blank" do
    event = Event.new(
      name: "Slug Nil",
      ticketing_mode: "free",
      actblue_form_url: ""
    )
    event.valid?
    assert_nil event.actblue_form_slug
  end

  # ─── matching_actblue_slug scope ─────────────────────────────────────────

  test "matching_actblue_slug finds by primary slug" do
    event = Event.create!(
      name: "Slug Primary Match",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/primary-slug"
    )
    assert_equal event, Event.matching_actblue_slug("primary-slug").first
  end

  test "matching_actblue_slug finds by alternate slug" do
    event = Event.create!(
      name: "Slug Alternate Match",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/original",
      alternate_form_slugs: ["replacement-a", "replacement-b"]
    )
    assert_equal event, Event.matching_actblue_slug("replacement-a").first
    assert_equal event, Event.matching_actblue_slug("replacement-b").first
  end

  test "matching_actblue_slug returns empty when slug matches nothing" do
    Event.create!(
      name: "Slug No Match",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/unrelated"
    )
    assert_empty Event.matching_actblue_slug("nope-not-a-slug")
  end

  # ─── alternate_form_slugs_text serialization ─────────────────────────────

  test "alternate_form_slugs_text= parses comma-separated input" do
    event = Event.new
    event.alternate_form_slugs_text = "first-alt, second-alt , third-alt"
    assert_equal %w[first-alt second-alt third-alt], event.alternate_form_slugs
  end

  test "alternate_form_slugs_text= rejects blanks" do
    event = Event.new
    event.alternate_form_slugs_text = "first, , ,second"
    assert_equal %w[first second], event.alternate_form_slugs
  end

  test "alternate_form_slugs_text renders stored array" do
    event = Event.new(alternate_form_slugs: %w[alpha beta])
    assert_equal "alpha, beta", event.alternate_form_slugs_text
  end

  # ─── ticket_tiers validation ────────────────────────────────────────────

  test "ticket_tiers validates structure — rejects missing name" do
    event = Event.new(
      name: "Tiers Bad",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/tiers-bad",
      ticket_tiers: [{ "name" => "", "amount_cents" => 5000 }]
    )
    assert_not event.valid?
    assert_match(/array of \{name, amount_cents\}/, event.errors[:ticket_tiers].first)
  end

  test "ticket_tiers validates structure — rejects non-integer amount" do
    event = Event.new(
      name: "Tiers Non Int",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/tiers-nonint",
      ticket_tiers: [{ "name" => "GA", "amount_cents" => "fifty" }]
    )
    assert_not event.valid?
  end

  test "ticket_tiers validates uniqueness — rejects duplicate amounts" do
    event = Event.new(
      name: "Tiers Dup",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/tiers-dup",
      ticket_tiers: [
        { "name" => "GA", "amount_cents" => 5000 },
        { "name" => "VIP", "amount_cents" => 5000 }
      ]
    )
    assert_not event.valid?
    assert_match(/unique/, event.errors[:ticket_tiers].first)
  end

  test "ticket_tiers_text setter parses human text into the jsonb structure" do
    event = Event.new(
      name: "Round Trip",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/round-trip"
    )
    event.ticket_tiers_text = "GA | 100\nStanding | 50"
    assert_equal [
      { "name" => "GA", "amount_cents" => 10000 },
      { "name" => "Standing", "amount_cents" => 5000 }
    ], event.ticket_tiers
  end

  private

  def ticketed_event_with_tiers
    Event.create!(
      name: "Ticketed Tier Test #{SecureRandom.hex(4)}",
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/tier-test-#{SecureRandom.hex(4)}",
      ticket_tiers: [
        { "name" => "Reserved Seat (GA)", "amount_cents" => 10000 },
        { "name" => "Standing Room Only", "amount_cents" => 5000 }
      ]
    )
  end
end
