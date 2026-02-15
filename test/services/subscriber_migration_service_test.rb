require "test_helper"

class SubscriberMigrationServiceTest < ActiveSupport::TestCase
  setup do
    @service = SubscriberMigrationService.new
  end

  test "converts EmailSubscriber to User with correct signup_metadata" do
    subscriber = EmailSubscriber.create!(email: "newperson@example.com", source_url: "https://garryslist.org/posts/test")

    result = @service.migrate_one(subscriber)

    assert_equal :migrated, result
    user = User.find_by(email_address: "newperson@example.com")
    assert_not_nil user
    assert_equal "legacy_subscriber", user.signup_metadata["signup_source"]
    assert_equal subscriber.id, user.signup_metadata["original_subscriber_id"]
    assert_equal "https://garryslist.org/posts/test", user.signup_metadata["original_source_url"]
    assert_not_nil user.signup_metadata["migrated_at"]
  end

  test "sets email_frequency to weekly" do
    subscriber = EmailSubscriber.create!(email: "weekly@example.com")

    @service.migrate_one(subscriber)

    user = User.find_by(email_address: "weekly@example.com")
    assert_equal "weekly", user.email_frequency
  end

  test "sets email_verified_at to nil (unverified)" do
    subscriber = EmailSubscriber.create!(email: "unverified@example.com")

    @service.migrate_one(subscriber)

    user = User.find_by(email_address: "unverified@example.com")
    assert_nil user.email_verified_at
  end

  test "does not create a Membership" do
    subscriber = EmailSubscriber.create!(email: "nomembership@example.com")

    @service.migrate_one(subscriber)

    user = User.find_by(email_address: "nomembership@example.com")
    assert_nil user.membership
  end

  test "skips duplicate when User with email already exists" do
    existing_email = users(:regular_user).email_address
    subscriber = EmailSubscriber.create!(email: existing_email)

    result = @service.migrate_one(subscriber)

    assert_equal :skipped_existing, result
  end

  test "skips blank emails" do
    subscriber = EmailSubscriber.new(email: "")
    subscriber.save(validate: false)

    result = @service.migrate_one(subscriber)

    assert_equal :skipped_invalid, result
  end

  test "skips invalid emails" do
    subscriber = EmailSubscriber.new(email: "not-an-email")
    subscriber.save(validate: false)

    result = @service.migrate_one(subscriber)

    assert_equal :skipped_invalid, result
  end

  test "preserves utm_params from original subscriber" do
    utm = { "utm_source" => "twitter", "utm_campaign" => "launch" }
    subscriber = EmailSubscriber.create!(email: "utmtest@example.com", utm_params: utm)

    @service.migrate_one(subscriber)

    user = User.find_by(email_address: "utmtest@example.com")
    assert_equal utm, user.signup_metadata["original_utm_params"]
  end

  test "migrate_all returns correct counts" do
    EmailSubscriber.create!(email: "batch1@example.com")
    EmailSubscriber.create!(email: "batch2@example.com")
    EmailSubscriber.create!(email: users(:regular_user).email_address) # duplicate

    result = @service.migrate_all

    assert_equal 2, result.migrated
    assert_equal 1, result.skipped_existing
    assert_equal 0, result.errors.size
  end

  test "legacy_subscribers scope finds migrated users" do
    subscriber = EmailSubscriber.create!(email: "scopetest@example.com")
    @service.migrate_one(subscriber)

    assert_includes User.legacy_subscribers.pluck(:email_address), "scopetest@example.com"
  end

  test "does not set password_digest" do
    subscriber = EmailSubscriber.create!(email: "nopassword@example.com")

    @service.migrate_one(subscriber)

    user = User.find_by(email_address: "nopassword@example.com")
    assert_nil user.password_digest
  end
end
