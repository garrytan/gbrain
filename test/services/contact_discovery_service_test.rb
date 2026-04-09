require "test_helper"

class ContactDiscoveryServiceTest < ActiveSupport::TestCase
  test "returns existing real user without creating a new record" do
    existing = users(:verified_user)
    result = ContactDiscoveryService.find_or_discover(existing.email_address)
    assert_equal existing, result
    assert_no_difference "User.count" do
      ContactDiscoveryService.find_or_discover(existing.email_address)
    end
  end

  test "returns existing discovered user without creating a new record" do
    discovered = ContactDiscoveryService.find_or_discover("discovered@example.com")
    assert_no_difference "User.count" do
      result = ContactDiscoveryService.find_or_discover("discovered@example.com")
      assert_equal discovered, result
    end
  end

  test "creates discovered user with correct flags for new email" do
    result = nil
    assert_difference "User.count", 1 do
      result = ContactDiscoveryService.find_or_discover("newperson@example.com", source: "inbox_cc")
    end

    assert_equal "newperson@example.com", result.email_address
    assert_equal "inbox_cc", result.discovered_via
    assert result.discovered_at.present?
    assert_equal "off", result.email_frequency
    assert result.force_password_reset
    assert_equal({ "signup_source" => "discovered_inbox_cc" }, result.signup_metadata)
    assert result.password_digest.present? # random password set
  end

  test "returns nil for garryslist email addresses" do
    assert_nil ContactDiscoveryService.find_or_discover("reply@garryslist.org")
    assert_nil ContactDiscoveryService.find_or_discover("team@garryslist.dev")
  end

  test "returns nil for blank email" do
    assert_nil ContactDiscoveryService.find_or_discover("")
    assert_nil ContactDiscoveryService.find_or_discover(nil)
    assert_nil ContactDiscoveryService.find_or_discover("  ")
  end

  test "handles race condition with RecordNotUnique" do
    # First create succeeds
    result1 = ContactDiscoveryService.find_or_discover("race@example.com")
    assert result1.present?

    # Simulate race: stub find_by_email_or_canonical to return nil first time, then return the user
    User.stubs(:find_by_email_or_canonical).with("race@example.com").returns(nil).then.returns(result1)
    User.stubs(:create!).raises(ActiveRecord::RecordNotUnique)

    result2 = ContactDiscoveryService.find_or_discover("race@example.com")
    assert_equal result1.id, result2.id
  ensure
    User.unstub(:find_by_email_or_canonical)
    User.unstub(:create!)
  end

  test "sets name when provided" do
    result = ContactDiscoveryService.find_or_discover("named@example.com", name: "Alice Jones")
    assert_equal "Alice Jones", result.name
  end

  test "normalizes email case and whitespace" do
    result = ContactDiscoveryService.find_or_discover("  UPPER@Example.COM  ")
    assert_equal "upper@example.com", result.email_address
  end

  test "same email in multiple calls returns same user" do
    first = ContactDiscoveryService.find_or_discover("multi@example.com", source: "inbox_cc")
    second = ContactDiscoveryService.find_or_discover("multi@example.com", source: "inbox_sender")
    assert_equal first.id, second.id
  end
end
