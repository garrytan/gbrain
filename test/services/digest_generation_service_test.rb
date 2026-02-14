require "test_helper"

class DigestGenerationServiceTest < ActiveSupport::TestCase
  setup do
    # Set email_frequency to weekly for verified_user
    @user = users(:verified_user)
    @user.update_columns(email_frequency: "weekly")

    stub_digest_writer_response(
      subject: "Test Subject",
      body: "Hi there\n\n-Garry"
    )
  end

  test "creates a digest run" do
    service = DigestGenerationService.new

    assert_difference "DigestRun.count", 1 do
      service.generate!("weekly", "manual")
    end

    run = DigestRun.last
    assert_equal "weekly", run.frequency
    assert_equal "manual", run.triggered_by
    assert_equal "active", run.audience
    assert_not_nil run.generation_started_at
  end

  test "precomputes post catalog on run" do
    # Create a published post
    post = posts(:published_post)
    post.update_columns(published_at: 1.day.ago)

    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual")

    assert run.post_catalog.is_a?(Array)
  end

  test "creates digest emails for eligible users" do
    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual")

    assert run.total_count > 0
    assert_equal run.total_count, run.digest_emails.count
  end

  test "fans out DigestEmailGenerationJob per email" do
    service = DigestGenerationService.new

    DigestEmailGenerationJob.expects(:perform_later).at_least_once

    run = service.generate!("weekly", "manual")

    # Jobs were enqueued for each email
    assert run.digest_emails.count > 0
  end

  test "excludes rejected users" do
    # User with rejected membership
    rejected_user = users(:regular_user)
    rejected_user.update_columns(email_frequency: "weekly")
    rejected_user.membership&.update_columns(status: "rejected")

    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual")

    user_ids = run.digest_emails.pluck(:user_id)
    refute_includes user_ids, rejected_user.id
  end

  test "excludes bounced emails" do
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "bounced",
      resend_email_id: "test_#{SecureRandom.hex(4)}"
    )

    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual")

    user_ids = run.digest_emails.pluck(:user_id)
    refute_includes user_ids, @user.id
  end

  test "handles no eligible users" do
    User.update_all(email_frequency: "off")

    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual")

    assert_equal 0, run.total_count
    assert_equal "ready_for_review", run.status
  end

  test "stores special instructions on run" do
    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual", special_instructions: "Focus on housing")

    assert_equal "Focus on housing", run.special_instructions
  end

  test "falls back to recent posts when none in date window" do
    # Make all posts older than 30 days, spread out so none are within 7 days of each other
    Post.published.update_all(published_at: 60.days.ago)

    service = DigestGenerationService.new
    run = service.generate!("weekly", "manual")

    # Should still have posts in catalog (fallback to most recent)
    assert run.post_catalog.present?, "Post catalog should not be empty when fallback is used"
    assert run.post_catalog.size <= 20
  end
end
