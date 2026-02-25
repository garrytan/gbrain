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
    duplicate = Event.new(name: @event.name, drip_interval_days: 3)
    refute duplicate.valid?
    assert_includes duplicate.errors[:name], "has already been taken"
  end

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

  test "drip_interval_days must be greater than 0" do
    @event.drip_interval_days = 0
    refute @event.valid?

    @event.drip_interval_days = -1
    refute @event.valid?

    @event.drip_interval_days = 1
    assert @event.valid?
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

  # ─── Template interpolation ─────────────────────────────────

  test "interpolate_template replaces all placeholders" do
    @event.update!(location: "SF City Hall")
    result = @event.interpolate_template(
      "Hey {{first_name}}, join {{event_name}} at {{location}} on {{event_date}}",
      first_name: "Garry"
    )
    assert_includes result, "Garry"
    assert_includes result, @event.name
    assert_includes result, "SF City Hall"
  end

  test "interpolate_template handles nil first_name" do
    result = @event.interpolate_template("Hey {{first_name}}", first_name: nil)
    assert_includes result, "Hey "
  end

  # ─── Drip templates ─────────────────────────────────────────

  test "drip_subject_for returns default template with interpolation" do
    subject = @event.drip_subject_for(1, first_name: "Garry")
    assert_includes subject, @event.name
    assert_includes subject, "invited"
  end

  test "drip_subject_for uses custom template when set" do
    @event.drip_1_subject = "Custom: {{first_name}}"
    subject = @event.drip_subject_for(1, first_name: "Garry")
    assert_equal "Custom: Garry", subject
  end

  test "drip_body_for returns default template" do
    body = @event.drip_body_for(1, first_name: "Garry")
    assert_includes body, "Garry"
    assert_includes body, @event.name
  end

  test "has_custom_drip? returns false by default" do
    refute @event.has_custom_drip?(1)
  end

  test "has_custom_drip? returns true with custom subject" do
    @event.drip_1_subject = "Custom"
    assert @event.has_custom_drip?(1)
  end

  # ─── Confirmation templates ─────────────────────────────────

  test "confirmation_subject_for returns default" do
    subject = @event.confirmation_subject_for(first_name: "Garry")
    assert_includes subject, "confirmed"
    assert_includes subject, @event.name
  end

  test "confirmation_body_for returns default with all placeholders" do
    @event.update!(location: "The Presidio")
    body = @event.confirmation_body_for(first_name: "Garry")
    assert_includes body, "Garry"
    assert_includes body, @event.name
    assert_includes body, "The Presidio"
  end

  test "has_custom_confirmation? returns false by default" do
    refute @event.has_custom_confirmation?
  end

  test "has_custom_confirmation? returns true with custom fields" do
    @event.confirmation_subject = "Custom confirm"
    assert @event.has_custom_confirmation?
  end
end
