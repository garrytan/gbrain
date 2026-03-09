require "test_helper"

class LinkClickBackfillServiceTest < ActiveSupport::TestCase
  setup do
    LinkClick.delete_all # clear fixture data for clean backfill tests
    @user = users(:verified_user)
    @short_link = short_links(:post_link)
    @user_email = user_emails(:approved_email)
    @user_email.update!(sent_message_id: "re_backfill_test")
  end

  test "creates EmailEvent for LinkClick with valid user_email" do
    click = LinkClick.create!(
      short_link: @short_link, user: @user, user_email: @user_email,
      ip_address: "10.0.0.1", user_agent: "TestAgent"
    )

    assert_difference "EmailEvent.count", 1 do
      LinkClickBackfillService.run(dry_run: false)
    end

    event = EmailEvent.last
    assert_equal @user.email_address, event.email_address
    assert_equal "clicked", event.event_type
    assert_equal "re_backfill_test", event.resend_email_id
    assert_equal "DigestMailer_digest", event.mailer_class
    assert_equal @short_link.original_url, event.clicked_url
    assert_equal @user.id, event.user_id
    assert_equal "gli_st_backfill", event.payload["source"]
    assert_equal click.id, event.payload["link_click_id"]
  end

  test "preserves original created_at timestamp" do
    original_time = 3.days.ago
    click = LinkClick.create!(
      short_link: @short_link, user: @user, user_email: @user_email,
      ip_address: "10.0.0.1", created_at: original_time
    )

    LinkClickBackfillService.run(dry_run: false)

    event = EmailEvent.last
    assert_in_delta original_time.to_i, event.created_at.to_i, 1
  end

  test "skips LinkClicks without user_email_id" do
    # The fixture link_click :first_click has user_email_id, but we test via count
    # Only LinkClicks with user_email_id should be processed
    LinkClick.create!(short_link: @short_link, ip_address: "10.0.0.1") # no user_email

    assert_no_difference "EmailEvent.count" do
      LinkClickBackfillService.run(dry_run: false)
    end
  end

  test "skips when user_email has no sent_message_id" do
    @user_email.update_column(:sent_message_id, nil)
    LinkClick.create!(
      short_link: @short_link, user: @user, user_email: @user_email,
      ip_address: "10.0.0.1"
    )

    result = LinkClickBackfillService.run(dry_run: false)
    assert_equal 1, result[:skipped]
    assert_equal 0, result[:created]
  end

  test "skips when user has no email_address" do
    User.any_instance.stubs(:email_address).returns(nil)
    LinkClick.create!(
      short_link: @short_link, user: @user, user_email: @user_email,
      ip_address: "10.0.0.1"
    )

    result = LinkClickBackfillService.run(dry_run: false)
    assert_equal 1, result[:skipped]
    assert_equal 0, result[:created]
  end

  test "dry run counts but does not create records" do
    LinkClick.create!(
      short_link: @short_link, user: @user, user_email: @user_email,
      ip_address: "10.0.0.1"
    )

    result = nil
    assert_no_difference "EmailEvent.count" do
      result = LinkClickBackfillService.run(dry_run: true)
    end
    assert_equal 1, result[:created] # counted but not created
  end

  test "aborts when backfill records already exist without force" do
    EmailEvent.create!(
      email_address: "backfill@example.com", event_type: "clicked",
      payload: { source: "gli_st_backfill" }
    )

    result = LinkClickBackfillService.run(dry_run: false, force: false)
    assert result[:aborted]
  end

  test "force true deletes existing backfill records before re-run" do
    old_backfill = EmailEvent.create!(
      email_address: "backfill@example.com", event_type: "clicked",
      payload: { source: "gli_st_backfill" }
    )
    LinkClick.create!(
      short_link: @short_link, user: @user, user_email: @user_email,
      ip_address: "10.0.0.1"
    )

    # Net change: -1 (delete old) + 1 (create new) = 0
    assert_no_difference "EmailEvent.count" do
      result = LinkClickBackfillService.run(dry_run: false, force: true)
      assert_nil result[:aborted]
      assert_equal 1, result[:created]
    end
    assert_not EmailEvent.exists?(old_backfill.id), "Old backfill record should be deleted"
  end

  test "skips click already bridged by RecordLinkClickJob" do
    # Simulate a bridge record that already exists
    EmailEvent.create!(
      email_address: @user.email_address, event_type: "clicked",
      resend_email_id: "re_backfill_test", user_id: @user.id,
      payload: { source: "gli_st_bridge" }
    )
    LinkClick.create!(
      short_link: @short_link, user: @user, user_email: @user_email,
      ip_address: "10.0.0.1"
    )

    result = LinkClickBackfillService.run(dry_run: false)
    assert_equal 1, result[:skipped]
    assert_equal 0, result[:created]
  end

  test "handles errors gracefully and continues processing" do
    LinkClick.create!(
      short_link: @short_link, user: @user, user_email: @user_email,
      ip_address: "10.0.0.1"
    )

    EmailEvent.stubs(:create!).raises(StandardError.new("DB error"))

    result = LinkClickBackfillService.run(dry_run: false)
    assert_equal 1, result[:errors]
    assert_equal 0, result[:created]
  end
end
