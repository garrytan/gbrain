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
end
