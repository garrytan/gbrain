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
end
