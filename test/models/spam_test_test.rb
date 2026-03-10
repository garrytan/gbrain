require "test_helper"

class SpamTestTest < ActiveSupport::TestCase
  test "valid statuses" do
    %w[pending processing completed failed cancelled].each do |status|
      spam_test = SpamTest.new(status: status)
      assert spam_test.valid?, "#{status} should be a valid status"
    end
  end

  test "rejects invalid status" do
    spam_test = SpamTest.new(status: "unknown")
    assert_not spam_test.valid?
    assert_includes spam_test.errors[:status], "is not included in the list"
  end

  test "mailreach_test_id uniqueness" do
    SpamTest.create!(status: "pending", mailreach_test_id: "abc123")
    duplicate = SpamTest.new(status: "pending", mailreach_test_id: "abc123")
    assert_not duplicate.valid?
  end

  test "mailreach_test_id allows nil" do
    SpamTest.create!(status: "pending", mailreach_test_id: nil)
    another = SpamTest.new(status: "pending", mailreach_test_id: nil)
    assert another.valid?
  end

  test "recent scope orders by created_at desc" do
    old = SpamTest.create!(status: "completed", created_at: 2.days.ago)
    new_test = SpamTest.create!(status: "pending", created_at: 1.hour.ago)
    assert_equal new_test, SpamTest.recent.first
  end

  test "processing scope" do
    SpamTest.create!(status: "processing")
    SpamTest.create!(status: "completed")
    SpamTest.create!(status: "pending")

    assert_equal 1, SpamTest.processing.count
    assert_equal "processing", SpamTest.processing.first.status
  end

  test "mark_completed! updates all fields" do
    spam_test = SpamTest.create!(status: "processing")
    spam_test.mark_completed!(
      inbox_rate: 85.0,
      spam_rate: 10.0,
      missing_rate: 5.0,
      results_json: { "results" => [] }
    )

    spam_test.reload
    assert_equal "completed", spam_test.status
    assert_equal 85.0, spam_test.inbox_rate
    assert_equal 10.0, spam_test.spam_rate
    assert_equal 5.0, spam_test.missing_rate
    assert_not_nil spam_test.tested_at
  end

  test "mark_failed! sets status and error_message" do
    spam_test = SpamTest.create!(status: "processing")
    spam_test.mark_failed!("Something went wrong")

    spam_test.reload
    assert_equal "failed", spam_test.status
    assert_equal "Something went wrong", spam_test.error_message
  end

  test "status query methods" do
    spam_test = SpamTest.new(status: "completed")
    assert spam_test.completed?
    assert_not spam_test.failed?
    assert_not spam_test.processing?
    assert_not spam_test.cancelled?

    spam_test.status = "failed"
    assert spam_test.failed?

    spam_test.status = "processing"
    assert spam_test.processing?

    spam_test.status = "cancelled"
    assert spam_test.cancelled?
  end

  test "terminal? returns true for completed, failed, and cancelled" do
    %w[completed failed cancelled].each do |status|
      spam_test = SpamTest.new(status: status)
      assert spam_test.terminal?, "#{status} should be terminal"
    end
  end

  test "terminal? returns false for pending and processing" do
    %w[pending processing].each do |status|
      spam_test = SpamTest.new(status: status)
      assert_not spam_test.terminal?, "#{status} should not be terminal"
    end
  end

  test "mark_cancelled! sets status to cancelled" do
    spam_test = SpamTest.create!(status: "processing")
    spam_test.mark_cancelled!

    spam_test.reload
    assert_equal "cancelled", spam_test.status
  end

  test "belongs_to triggered_by user" do
    admin = users(:admin_user)
    spam_test = SpamTest.create!(status: "pending", triggered_by: admin)
    assert_equal admin, spam_test.triggered_by
  end

  test "triggered_by is optional" do
    spam_test = SpamTest.new(status: "pending", triggered_by: nil)
    assert spam_test.valid?
  end

  # ═══ email_type ═══

  test "valid email types" do
    SpamTest::EMAIL_TYPES.each do |type|
      spam_test = SpamTest.new(status: "pending", email_type: type)
      assert spam_test.valid?, "#{type} should be a valid email type"
    end
  end

  test "rejects invalid email type" do
    spam_test = SpamTest.new(status: "pending", email_type: "bogus")
    assert_not spam_test.valid?
    assert_includes spam_test.errors[:email_type], "is not included in the list"
  end

  test "email_type defaults to nil" do
    spam_test = SpamTest.create!(status: "pending")
    assert_nil spam_test.email_type
  end

  # ═══ rates_from_summary ═══

  test "rates_from_summary computes rates from INBOX/SPAM counts" do
    rates = SpamTest.rates_from_summary({ "INBOX" => 16, "SPAM" => 13 })
    assert_in_delta 55.2, rates[:inbox_rate], 0.1
    assert_in_delta 44.8, rates[:spam_rate], 0.1
    assert_equal 0.0, rates[:missing_rate]
  end

  test "rates_from_summary returns nil for blank summary" do
    assert_nil SpamTest.rates_from_summary(nil)
    assert_nil SpamTest.rates_from_summary({})
  end

  test "rates_from_summary returns nil when counts are zero" do
    assert_nil SpamTest.rates_from_summary({ "INBOX" => 0, "SPAM" => 0 })
  end
end
