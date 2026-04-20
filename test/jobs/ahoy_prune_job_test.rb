require "test_helper"

class AhoyPruneJobTest < ActiveJob::TestCase
  setup do
    Ahoy::Event.delete_all
    Ahoy::Visit.delete_all
  end

  teardown do
    Ahoy::Event.delete_all
    Ahoy::Visit.delete_all
  end

  test "deletes visits and events older than the retention window" do
    old_visit = Ahoy::Visit.create!(
      visit_token: SecureRandom.uuid,
      visitor_token: SecureRandom.uuid,
      started_at: 200.days.ago
    )
    fresh_visit = Ahoy::Visit.create!(
      visit_token: SecureRandom.uuid,
      visitor_token: SecureRandom.uuid,
      started_at: 10.days.ago
    )
    old_event = Ahoy::Event.create!(visit_id: old_visit.id, name: "$pageview", time: 200.days.ago)
    fresh_event = Ahoy::Event.create!(visit_id: fresh_visit.id, name: "$pageview", time: 10.days.ago)

    AhoyPruneJob.new.perform

    refute Ahoy::Visit.exists?(old_visit.id)
    assert Ahoy::Visit.exists?(fresh_visit.id)
    refute Ahoy::Event.exists?(old_event.id)
    assert Ahoy::Event.exists?(fresh_event.id)
  end

  test "respects custom retention window" do
    Ahoy::Visit.create!(
      visit_token: SecureRandom.uuid,
      visitor_token: SecureRandom.uuid,
      started_at: 40.days.ago
    )
    Ahoy::Visit.create!(
      visit_token: SecureRandom.uuid,
      visitor_token: SecureRandom.uuid,
      started_at: 20.days.ago
    )

    AhoyPruneJob.new.perform(retention_days: 30)

    assert_equal 1, Ahoy::Visit.count
  end

  test "has limits_concurrency" do
    assert_not_nil AhoyPruneJob.concurrency_key
  end
end
