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

  test "event run flow creates user_emails and enqueues EventEmailGenerationJob" do
    run = EventEmailRun.new(
      event: @event,
      email_type: "initial_invite",
      audience: "all",
      status: "pending",
      total_count: 0
    )
    run.blocks = run.default_blocks_for(@event)
    run.save!

    fake_users = User.where(id: users(:admin_user).id)
    EmailRunRecipientResolver.any_instance.stubs(:users).returns(fake_users)

    assert_enqueued_with(job: EventEmailGenerationJob) do
      EmailRunGenerationService.new(run).generate!
    end

    run.reload
    assert_equal "generating", run.status
    assert_equal 1, run.total_count
    email = run.user_emails.first
    assert_equal "event_initial_invite", email.email_type
    assert_equal run.id, email.event_email_run_id
  end
end
