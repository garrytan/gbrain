require "test_helper"

class ResendDiagnosticServiceTest < ActiveSupport::TestCase
  setup do
    @service = ResendDiagnosticService.new
  end

  test "run_all returns all diagnostic sections" do
    result = @service.run_all

    assert result.key?(:api_key)
    assert result.key?(:webhook_secret)
    assert result.key?(:staging_webhook_secret)
    assert result.key?(:reply_domain)
    assert result.key?(:email_event_stats)
    assert result.key?(:recent_events)
    assert result.key?(:user_reply_stats)
    assert result.key?(:recent_failures)
  end

  test "check_api_key reports presence and prefix" do
    result = @service.check_api_key

    # In test env, credentials may or may not have Resend key
    assert result.key?(:present)
    if result[:present]
      assert result[:prefix].end_with?("...")
      assert result[:length] > 0
    end
  end

  test "check_webhook_secret reports presence" do
    result = @service.check_webhook_secret
    assert result.key?(:present)
  end

  test "check_staging_webhook_secret reports presence" do
    result = @service.check_staging_webhook_secret
    assert result.key?(:present)
  end

  test "email_event_stats returns totals and breakdown" do
    result = @service.email_event_stats

    assert result.key?(:total)
    if result[:total] > 0
      assert result.key?(:by_type)
      assert result.key?(:oldest)
      assert result.key?(:newest)
    end
  end

  test "email_event_stats handles empty table" do
    EmailEvent.delete_all
    result = @service.email_event_stats
    assert_equal 0, result[:total]
  end

  test "recent_events returns array of hashes" do
    result = @service.recent_events
    assert_kind_of Array, result
    result.each do |event|
      assert event.key?(:id)
      assert event.key?(:event_type)
      assert event.key?(:email_address)
    end
  end

  test "user_reply_stats returns totals and breakdown" do
    result = @service.user_reply_stats
    assert result.key?(:total)
  end

  test "recent_failures only includes bounce/complaint/delayed events" do
    # Create a non-failure event
    EmailEvent.create!(
      email_address: "test@example.com",
      event_type: "delivered",
      resend_email_id: "re_test1",
      webhook_id: "wh_delivered_test"
    )

    # Create a failure event
    EmailEvent.create!(
      email_address: "test@example.com",
      event_type: "bounced",
      resend_email_id: "re_test2",
      webhook_id: "wh_bounced_test"
    )

    result = @service.recent_failures
    event_types = result.map { |f| f[:event_type] }
    assert_not_includes event_types, "delivered"
    assert_includes event_types, "bounced"
  end

  test "reply_domain returns configured domain" do
    result = @service.run_all
    assert_equal AppConstants.reply_domain, result[:reply_domain]
  end
end
