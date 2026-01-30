require "test_helper"

class WaitlistEntryTest < ActiveSupport::TestCase
  test "valid with proper email" do
    entry = WaitlistEntry.new(email: "test@example.com")
    assert entry.valid?
  end

  test "invalid without email" do
    entry = WaitlistEntry.new(email: nil)
    assert_not entry.valid?
    assert_includes entry.errors[:email], "can't be blank"
  end

  test "invalid with malformed email" do
    invalid_emails = ["not-an-email", "missing@tld", "@no-local.com", "spaces in@email.com"]
    invalid_emails.each do |email|
      entry = WaitlistEntry.new(email: email)
      assert_not entry.valid?, "#{email} should be invalid"
    end
  end

  test "valid with various email formats" do
    valid_emails = ["user@example.com", "user.name@example.com", "user+tag@example.co.uk", "USER@EXAMPLE.COM"]
    valid_emails.each do |email|
      entry = WaitlistEntry.new(email: email)
      assert entry.valid?, "#{email} should be valid"
    end
  end

  test "downcases email before save" do
    entry = WaitlistEntry.create!(email: "TEST@EXAMPLE.COM")
    assert_equal "test@example.com", entry.email
  end

  test "strips whitespace from email" do
    entry = WaitlistEntry.create!(email: "  test@example.com  ")
    assert_equal "test@example.com", entry.email
  end

  test "enforces uniqueness case-insensitively" do
    WaitlistEntry.create!(email: "test@example.com")
    duplicate = WaitlistEntry.new(email: "TEST@example.com")
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:email], "is already on the waitlist"
  end

  test "recent scope orders by created_at desc" do
    old = WaitlistEntry.create!(email: "old@example.com", created_at: 2.days.ago)
    new = WaitlistEntry.create!(email: "new@example.com", created_at: 1.day.ago)
    assert_equal [new, old], WaitlistEntry.recent.to_a
  end
end
