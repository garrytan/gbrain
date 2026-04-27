require "test_helper"

class EmailRunGenerationServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @event = events(:launch_party)
  end

  test "raises on empty audience for generic run" do
    run = GenericEmailRun.create!(
      name: "Empty",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: {}
    )
    assert_raises(EmailRunGenerationService::EmptyAudienceError) do
      EmailRunGenerationService.new(run).generate!
    end
  end

  test "raises on invalid status" do
    run = GenericEmailRun.create!(
      name: "Sending",
      email_type: "initial_invite",
      status: "sending",
      audience_filter: { "membership_status" => ["member"] }
    )
    assert_raises(EmailRunGenerationService::InvalidStateError) do
      EmailRunGenerationService.new(run).generate!
    end
  end

  test "generic run flow creates user_emails and enqueues GenericEmailGenerationJob" do
    run = GenericEmailRun.create!(
      name: "Test Generic",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: { "membership_status" => ["member"], "exclude_press" => true }
    )

    fake_users = User.where(id: users(:admin_user).id)
    EmailRunRecipientResolver.any_instance.stubs(:users).returns(fake_users)

    assert_enqueued_with(job: GenericEmailGenerationJob) do
      EmailRunGenerationService.new(run).generate!
    end

    run.reload
    assert_equal "generating", run.status
    assert_equal 1, run.total_count
    email = run.user_emails.first
    assert_equal "generic", email.email_type
    assert_equal run.id, email.generic_email_run_id
    assert_equal "pending", email.status
  end

  test "event-attached generic run enqueues GenericEmailGenerationJob" do
    run = GenericEmailRun.new(
      name: "evt",
      event: @event,
      email_type: "save_the_date",
      status: "pending",
      audience_filter: {}
    )
    run.blocks = run.default_blocks_for(@event)
    run.save!

    fake_users = User.where(id: users(:admin_user).id)
    EmailRunRecipientResolver.any_instance.stubs(:users).returns(fake_users)

    assert_enqueued_with(job: GenericEmailGenerationJob) do
      EmailRunGenerationService.new(run).generate!
    end

    run.reload
    assert_equal "generating", run.status
    assert_equal 1, run.total_count
    email = run.user_emails.first
    # Event-typed runs tag user_emails with "event_<type>" for analytics
    # continuity with MAILER_CLASS_MAP / EVENT_EMAIL_TYPES / SpamTestEmailRenderer.
    assert_equal "event_save_the_date", email.email_type
    assert_equal run.id, email.generic_email_run_id
  end

  test "pre-flights static run with blank static_subject and refuses to generate" do
    # Static run = no AI block. Without static_subject, generating would
    # mark every recipient failed one-by-one. Pre-flight catches it as a
    # single clear error before any status flip.
    run = GenericEmailRun.create!(
      name: "INTERNAL ADMIN LABEL",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: { "membership_status" => ["member"] },
      blocks: [{ "id" => "t1", "type" => "text", "content" => "static" }]
    )

    error = assert_raises(EmailRunGenerationService::Error) do
      EmailRunGenerationService.new(run).generate!
    end
    assert_match(/no AI block.*Set the Subject field/i, error.message)
    assert_equal "pending", run.reload.status,
      "Status must NOT flip to generating when pre-flight fails"
  end
end
