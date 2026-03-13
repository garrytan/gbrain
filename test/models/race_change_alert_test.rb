require "test_helper"

class RaceChangeAlertTest < ActiveSupport::TestCase
  setup do
    @election = elections(:november_2026)
    @race = races(:sf_mayor_2026)
  end

  test "valid withdrawal alert" do
    alert = RaceChangeAlert.new(
      election: @election,
      race: @race,
      change_type: "withdrawal",
      person_name: "Jane Doe",
      status: "pending",
      confidence: "high",
      detected_at: Time.current
    )
    assert alert.valid?
  end

  test "valid new_entry alert" do
    alert = RaceChangeAlert.new(
      election: @election,
      race: @race,
      change_type: "new_entry",
      person_name: "John Smith",
      status: "pending",
      confidence: "medium",
      detected_at: Time.current
    )
    assert alert.valid?
  end

  test "invalid without change_type" do
    alert = RaceChangeAlert.new(election: @election, race: @race, person_name: "Test")
    assert_not alert.valid?
    assert alert.errors[:change_type].any?
  end

  test "invalid without person_name" do
    alert = RaceChangeAlert.new(election: @election, race: @race, change_type: "withdrawal")
    assert_not alert.valid?
    assert alert.errors[:person_name].any?
  end

  test "invalid change_type value" do
    alert = RaceChangeAlert.new(election: @election, race: @race, change_type: "unknown", person_name: "Test")
    assert_not alert.valid?
  end

  test "pending scope" do
    RaceChangeAlert.create!(election: @election, race: @race, change_type: "withdrawal", person_name: "Pending Person", detected_at: Time.current)
    RaceChangeAlert.create!(election: @election, race: @race, change_type: "new_entry", person_name: "Resolved Person", status: "approved", detected_at: Time.current)

    pending = RaceChangeAlert.pending
    assert pending.any? { |a| a.person_name == "Pending Person" }
    assert_not pending.any? { |a| a.person_name == "Resolved Person" }
  end

  test "withdrawal? and new_entry? helpers" do
    withdrawal = RaceChangeAlert.new(change_type: "withdrawal")
    new_entry = RaceChangeAlert.new(change_type: "new_entry")

    assert withdrawal.withdrawal?
    assert_not withdrawal.new_entry?
    assert new_entry.new_entry?
    assert_not new_entry.withdrawal?
  end

  test "dedup index prevents duplicate pending alerts for same race+type+person" do
    attrs = { election: @election, race: @race, change_type: "withdrawal", person_name: "Dupe Person", detected_at: Time.current }
    RaceChangeAlert.create!(attrs)

    assert_raises(ActiveRecord::RecordNotUnique) do
      RaceChangeAlert.create!(attrs)
    end
  end

  test "allows same person+type after first is resolved" do
    attrs = { election: @election, race: @race, change_type: "withdrawal", person_name: "Dupe Person", detected_at: Time.current }
    first = RaceChangeAlert.create!(attrs)
    first.update!(status: "dismissed")

    # Second pending alert with same data should now be allowed
    second = RaceChangeAlert.create!(attrs)
    assert second.persisted?
  end
end
