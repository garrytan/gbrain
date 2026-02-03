require "test_helper"

class EmailSubscriberTest < ActiveSupport::TestCase
  test "valid with proper email" do
    subscriber = EmailSubscriber.new(email: "test@example.com")
    assert subscriber.valid?
  end

  test "invalid without email" do
    subscriber = EmailSubscriber.new(email: nil)
    assert_not subscriber.valid?
    assert_includes subscriber.errors[:email], "can't be blank"
  end

  test "invalid with malformed email" do
    invalid_emails = ["not-an-email", "missing@tld", "@no-local.com", "spaces in@email.com"]
    invalid_emails.each do |email|
      subscriber = EmailSubscriber.new(email: email)
      assert_not subscriber.valid?, "#{email} should be invalid"
    end
  end

  test "valid with various email formats" do
    valid_emails = ["user@example.com", "user.name@example.com", "user+tag@example.co.uk", "USER@EXAMPLE.COM"]
    valid_emails.each do |email|
      subscriber = EmailSubscriber.new(email: email)
      assert subscriber.valid?, "#{email} should be valid"
    end
  end

  test "downcases email before save" do
    subscriber = EmailSubscriber.create!(email: "TEST@EXAMPLE.COM")
    assert_equal "test@example.com", subscriber.email
  end

  test "strips whitespace from email" do
    subscriber = EmailSubscriber.create!(email: "  test@example.com  ")
    assert_equal "test@example.com", subscriber.email
  end

  test "enforces uniqueness case-insensitively" do
    EmailSubscriber.create!(email: "test@example.com")
    duplicate = EmailSubscriber.new(email: "TEST@example.com")
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:email], "is already subscribed"
  end

  test "recent scope orders by created_at desc" do
    old = EmailSubscriber.create!(email: "old@example.com", created_at: 2.days.ago)
    new_sub = EmailSubscriber.create!(email: "new@example.com", created_at: 1.day.ago)
    assert_equal [new_sub, old], EmailSubscriber.recent.to_a
  end

  test "from_posts scope returns only subscribers with source_url" do
    with_source = EmailSubscriber.create!(email: "post@example.com", source_url: "https://example.com/posts/1")
    without_source = EmailSubscriber.create!(email: "homepage@example.com")

    assert_includes EmailSubscriber.from_posts, with_source
    assert_not_includes EmailSubscriber.from_posts, without_source
  end

  test "can store source_url" do
    subscriber = EmailSubscriber.create!(
      email: "test@example.com",
      source_url: "https://example.com/posts/my-post"
    )
    assert_equal "https://example.com/posts/my-post", subscriber.source_url
  end

  test "can store utm_params" do
    subscriber = EmailSubscriber.create!(
      email: "test@example.com",
      utm_params: { "utm_source" => "twitter", "utm_medium" => "social" }
    )
    assert_equal "twitter", subscriber.utm_params["utm_source"]
    assert_equal "social", subscriber.utm_params["utm_medium"]
  end

  test "extract_utm_params extracts UTM parameters from URL" do
    url = "https://example.com/post?utm_source=twitter&utm_medium=social&utm_campaign=launch&other=ignored"
    params = EmailSubscriber.extract_utm_params(url)

    assert_equal "twitter", params["utm_source"]
    assert_equal "social", params["utm_medium"]
    assert_equal "launch", params["utm_campaign"]
    assert_nil params["other"]
  end

  test "extract_utm_params returns empty hash for URL without UTM params" do
    url = "https://example.com/post?foo=bar"
    params = EmailSubscriber.extract_utm_params(url)
    assert_equal({}, params)
  end

  test "extract_utm_params returns empty hash for blank URL" do
    assert_equal({}, EmailSubscriber.extract_utm_params(nil))
    assert_equal({}, EmailSubscriber.extract_utm_params(""))
  end

  test "extract_utm_params handles invalid URLs gracefully" do
    assert_equal({}, EmailSubscriber.extract_utm_params("not a url"))
  end
end
