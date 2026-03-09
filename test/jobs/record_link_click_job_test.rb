require "test_helper"

class RecordLinkClickJobTest < ActiveSupport::TestCase
  test "creates a link click record" do
    sl = short_links(:post_link)
    user = users(:verified_user)
    email = user_emails(:approved_email)

    assert_difference "LinkClick.count", 1 do
      RecordLinkClickJob.perform_now(sl.id, user.id, email.id, "10.0.0.1", "TestAgent", "https://mail.google.com")
    end

    click = LinkClick.last
    assert_equal sl.id, click.short_link_id
    assert_equal user.id, click.user_id
    assert_equal email.id, click.user_email_id
    assert_equal "10.0.0.1", click.ip_address
    assert_equal "TestAgent", click.user_agent
    assert_equal "https://mail.google.com", click.referrer
  end

  test "creates click with nil user and email" do
    sl = short_links(:post_link)

    assert_difference "LinkClick.count", 1 do
      RecordLinkClickJob.perform_now(sl.id, nil, nil, "10.0.0.1", nil, nil)
    end

    click = LinkClick.last
    assert_nil click.user_id
    assert_nil click.user_email_id
  end

  test "handles missing short_link gracefully" do
    assert_nothing_raised do
      RecordLinkClickJob.perform_now(999999, nil, nil, "10.0.0.1", nil, nil)
    end
  end

  test "handles deleted user gracefully" do
    sl = short_links(:post_link)

    assert_nothing_raised do
      RecordLinkClickJob.perform_now(sl.id, 999999, nil, "10.0.0.1", nil, nil)
    end
  end

  # ═══ EmailEvent bridge ═══

  test "bridge creates EmailEvent when user_email has sent_message_id" do
    sl = short_links(:post_link)
    user = users(:verified_user)
    email = user_emails(:approved_email)
    email.update!(sent_message_id: "re_test_bridge_123")

    assert_difference ["LinkClick.count", "EmailEvent.count"], 1 do
      RecordLinkClickJob.perform_now(sl.id, user.id, email.id, "10.0.0.1", "TestAgent", "https://mail.google.com")
    end

    event = EmailEvent.last
    assert_equal user.email_address, event.email_address
    assert_equal "clicked", event.event_type
    assert_equal "re_test_bridge_123", event.resend_email_id
    assert_equal "DigestMailer_digest", event.mailer_class
    assert_equal sl.original_url, event.clicked_url
    assert_equal user.id, event.user_id
    assert_equal "gli_st_bridge", event.payload["source"]
    assert_equal sl.id, event.payload["short_link_id"]
  end

  test "bridge skips when user_email_id is nil" do
    sl = short_links(:post_link)

    assert_difference "LinkClick.count", 1 do
      assert_no_difference "EmailEvent.count" do
        RecordLinkClickJob.perform_now(sl.id, nil, nil, "10.0.0.1", nil, nil)
      end
    end
  end

  test "bridge skips when UserEmail not found" do
    sl = short_links(:post_link)
    user = users(:verified_user)
    email = user_emails(:approved_email)
    email.update!(sent_message_id: "re_test_not_found")

    # Stub find_by to return nil, simulating a deleted UserEmail
    UserEmail.stubs(:find_by).returns(nil)

    assert_difference "LinkClick.count", 1 do
      assert_no_difference "EmailEvent.count" do
        RecordLinkClickJob.perform_now(sl.id, user.id, email.id, "10.0.0.1", nil, nil)
      end
    end
  end

  test "bridge skips when sent_message_id is nil" do
    sl = short_links(:post_link)
    user = users(:verified_user)
    email = user_emails(:approved_email)
    email.update_column(:sent_message_id, nil)

    assert_difference "LinkClick.count", 1 do
      assert_no_difference "EmailEvent.count" do
        RecordLinkClickJob.perform_now(sl.id, user.id, email.id, "10.0.0.1", nil, nil)
      end
    end
  end

  test "bridge skips when user has no email_address" do
    sl = short_links(:post_link)
    email = user_emails(:approved_email)
    email.update!(sent_message_id: "re_test_no_email")
    User.any_instance.stubs(:email_address).returns(nil)

    assert_difference "LinkClick.count", 1 do
      assert_no_difference "EmailEvent.count" do
        RecordLinkClickJob.perform_now(sl.id, email.user_id, email.id, "10.0.0.1", nil, nil)
      end
    end
  end

  test "bridge is idempotent on retry — does not create duplicate EmailEvent" do
    sl = short_links(:post_link)
    user = users(:verified_user)
    email = user_emails(:approved_email)
    email.update!(sent_message_id: "re_test_idempotent")

    # First execution creates the bridge record
    RecordLinkClickJob.perform_now(sl.id, user.id, email.id, "10.0.0.1", nil, nil)
    assert_equal 1, EmailEvent.where(resend_email_id: "re_test_idempotent", user_id: user.id).count

    # Simulated retry: creates another LinkClick but NOT another EmailEvent
    assert_no_difference "EmailEvent.count" do
      RecordLinkClickJob.perform_now(sl.id, user.id, email.id, "10.0.0.1", nil, nil)
    end
  end

  test "bridge failure does not prevent LinkClick creation" do
    sl = short_links(:post_link)
    user = users(:verified_user)
    email = user_emails(:approved_email)
    email.update!(sent_message_id: "re_test_failure")

    EmailEvent.stubs(:create!).raises(StandardError.new("DB connection lost"))

    assert_difference "LinkClick.count", 1 do
      assert_nothing_raised do
        RecordLinkClickJob.perform_now(sl.id, user.id, email.id, "10.0.0.1", nil, nil)
      end
    end
  end
end
