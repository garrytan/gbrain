require "test_helper"

class EventEmailSendServiceTest < ActiveSupport::TestCase
  setup do
    @service = EventEmailSendService.new
    @event = events(:launch_party)
    @user = users(:regular_user)
    @invitation = EventInvitation.create!(
      event: @event,
      user: @user,
      status: "awaiting_reply"
    )

    # Stub mailer to return a controllable delivery
    @mock_message = mock("mail_message")
    @mock_message.stubs(:message_id).returns("<test-resend-123@resend.dev>")
    @mock_delivery = mock("message_delivery")
    @mock_delivery.stubs(:deliver_now).returns(@mock_message)
    EventMailer.stubs(:drip_1).returns(@mock_delivery)
    EventMailer.stubs(:drip_2).returns(@mock_delivery)
    EventMailer.stubs(:drip_3).returns(@mock_delivery)
  end

  # ─── send_single! ─────────────────────────────────────────

  test "send_single! creates UserEmail and marks sent" do
    user_email = @service.send_single!(@invitation, drip_step: 1)

    assert_equal "event_invitation", user_email.email_type
    assert_equal "sent", user_email.status
    assert_equal "test-resend-123@resend.dev", user_email.sent_message_id
    assert_not_nil user_email.sent_at
    assert_equal @invitation.id, user_email.event_invitation_id
    assert_equal @user.id, user_email.user_id
  end

  test "send_single! stores drip_step in user_context" do
    user_email = @service.send_single!(@invitation, drip_step: 2)

    assert_equal({ "drip_step" => 2 }, user_email.user_context)
  end

  test "send_single! calls start_drip! for step 1" do
    @service.send_single!(@invitation, drip_step: 1)

    @invitation.reload
    assert_equal 1, @invitation.drip_step
    assert_not_nil @invitation.next_drip_at
    assert_not_nil @invitation.invited_at
  end

  test "send_single! calls advance_drip! for step 2" do
    @invitation.update!(drip_step: 1, last_drip_at: 3.days.ago, next_drip_at: 1.hour.ago, invited_at: 3.days.ago)

    @service.send_single!(@invitation, drip_step: 2)

    @invitation.reload
    assert_equal 2, @invitation.drip_step
    assert_not_nil @invitation.last_drip_at
  end

  test "send_single! advances to final step with nil next_drip_at" do
    @invitation.update!(drip_step: 2, last_drip_at: 3.days.ago, next_drip_at: 1.hour.ago, invited_at: 6.days.ago)

    @service.send_single!(@invitation, drip_step: 3)

    @invitation.reload
    assert_equal 3, @invitation.drip_step
    assert_nil @invitation.next_drip_at
  end

  test "send_single! skips opted-out users" do
    @user.update!(event_notifications: false)

    user_email = @service.send_single!(@invitation, drip_step: 1)

    assert_equal "skipped", user_email.status
    assert_equal "User opted out of event emails", user_email.error_message
    assert_equal 0, @invitation.reload.drip_step
  end

  test "send_single! skips bounced addresses" do
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "bounced",
      resend_email_id: "bounce_123"
    )

    user_email = @service.send_single!(@invitation, drip_step: 1)

    assert_equal "bounced", user_email.status
    assert_equal "Recipient address bounced", user_email.error_message
    assert_equal 0, @invitation.reload.drip_step
  end

  test "send_single! marks failed and re-raises on error" do
    EventMailer.stubs(:drip_1).raises(RuntimeError, "Resend API timeout")

    assert_raises(RuntimeError, "Resend API timeout") do
      @service.send_single!(@invitation, drip_step: 1)
    end

    user_email = UserEmail.find_by(event_invitation: @invitation, email_type: "event_invitation")
    assert_equal "failed", user_email.status
    assert_match "Resend API timeout", user_email.error_message
    assert_equal 0, @invitation.reload.drip_step
  end

  test "send_single! is idempotent via find_or_create_by!" do
    ue1 = @service.send_single!(@invitation, drip_step: 1)

    # Simulate retry: reset status
    ue1.update!(status: "approved", sent_message_id: nil, sent_at: nil)

    ue2 = @service.send_single!(@invitation, drip_step: 1)

    assert_equal ue1.id, ue2.id
    assert_equal "sent", ue2.status
  end

  test "unique index prevents duplicate UserEmails for same invitation+context" do
    UserEmail.create!(
      event_invitation: @invitation,
      user: @user,
      email_type: "event_invitation",
      status: "sent",
      user_context: { "drip_step" => 1 }
    )

    assert_raises(ActiveRecord::RecordNotUnique) do
      UserEmail.create!(
        event_invitation: @invitation,
        user: @user,
        email_type: "event_invitation",
        status: "approved",
        user_context: { "drip_step" => 1 }
      )
    end
  end

  test "send_single! does not mask drip update failure" do
    EventInvitation.any_instance.stubs(:start_drip!).raises(ActiveRecord::RecordInvalid.new(@invitation))

    user_email = @service.send_single!(@invitation, drip_step: 1)

    # Email still marked sent despite drip update failure
    assert_equal "sent", user_email.status
  end

  # ─── send_batch! ──────────────────────────────────────────

  test "send_batch! creates UserEmails and delegates to ResendBatchSender" do
    mock_sender = mock("batch_sender")
    mock_sender.expects(:send_batch!).returns({ sent: 1, failed: 0, skipped: 0, errors: [] })
    ResendBatchSender.stubs(:new).returns(mock_sender)

    results = @service.send_batch!([@invitation], drip_step: 1)

    assert_equal 1, results[:sent]
    ue = UserEmail.find_by(event_invitation: @invitation, email_type: "event_invitation")
    assert_not_nil ue
    assert_equal "approved", ue.status # approved before batch sender processes
    assert_equal @user.id, ue.user_id
  end

  test "send_batch! creates UserEmails with correct drip_step context" do
    mock_sender = mock("batch_sender")
    mock_sender.stubs(:send_batch!).returns({ sent: 0, failed: 0, skipped: 0, errors: [] })
    ResendBatchSender.stubs(:new).returns(mock_sender)

    @service.send_batch!([@invitation], drip_step: 2)

    ue = UserEmail.find_by(event_invitation: @invitation, email_type: "event_invitation")
    assert_equal({ "drip_step" => 2 }, ue.user_context)
  end

  test "send_batch! is idempotent on retry" do
    mock_sender = mock("batch_sender")
    mock_sender.stubs(:send_batch!).returns({ sent: 1, failed: 0, skipped: 0, errors: [] })
    ResendBatchSender.stubs(:new).returns(mock_sender)

    @service.send_batch!([@invitation], drip_step: 1)
    @service.send_batch!([@invitation], drip_step: 1)

    assert_equal 1, UserEmail.where(event_invitation: @invitation, email_type: "event_invitation").count
  end

  test "send_batch! filters out opted-out users" do
    batch_event = Event.create!(name: "Batch Opt-Out Test Event")
    opted_out_user = users(:verified_user)
    opted_out_user.update!(event_notifications: false)
    opted_in_inv = EventInvitation.create!(event: batch_event, user: @user, status: "awaiting_reply")
    opted_out_inv = EventInvitation.create!(event: batch_event, user: opted_out_user, status: "awaiting_reply")

    mock_sender = mock("batch_sender")
    mock_sender.expects(:send_batch!).with do |sendable, **_opts|
      # Only the non-opted-out invitation should make it through
      sendable.count == 1
    end.returns({ sent: 1, failed: 0, skipped: 0, errors: [] })
    ResendBatchSender.stubs(:new).returns(mock_sender)

    results = @service.send_batch!([opted_in_inv, opted_out_inv], drip_step: 1)

    assert_equal 1, results[:sent]
    # Opted-out user should NOT have a UserEmail created
    assert_nil UserEmail.find_by(event_invitation: opted_out_inv)
  end

  # ─── retry_failed! ────────────────────────────────────────

  test "retry_failed! delegates to ResendBatchSender.retry_failed!" do
    UserEmail.create!(
      event_invitation: @invitation,
      user: @user,
      email_type: "event_invitation",
      status: "failed",
      error_message: "API timeout",
      user_context: { "drip_step" => 1 }
    )

    ResendBatchSender.expects(:retry_failed!).returns({ sent: 1, failed: 0, skipped: 0, errors: [] })

    results = EventEmailSendService.retry_failed!(@event)

    assert_equal 1, results[:sent]
  end

  test "retry_failed! returns noop when no failed emails" do
    results = EventEmailSendService.retry_failed!(@event)

    assert_equal 0, results[:sent]
    assert_equal 0, results[:failed]
  end

  # ─── backfill! ────────────────────────────────────────────
  # Use a separate event for backfill tests to avoid fixture invitation interference
  # (fixture verified_user_launch has drip_step: 1 and no UserEmail records)

  test "backfill! creates sent records for confirmed deliveries" do
    bf_event, bf_inv = create_backfill_scenario!(drip_step: 2)

    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "delivered",
      mailer_class: "EventMailer_drip_1",
      resend_email_id: "resend_1",
      created_at: 5.days.ago
    )
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "delivered",
      mailer_class: "EventMailer_drip_2",
      resend_email_id: "resend_2",
      created_at: 2.days.ago
    )

    results = EventEmailSendService.backfill!(bf_event)

    assert_equal 2, results[:confirmed]
    assert_equal 0, results[:reset]
    assert_equal 0, results[:resent][:sent]

    ues = UserEmail.where(event_invitation: bf_inv, email_type: "event_invitation")
    assert_equal 2, ues.count
    assert ues.all? { |ue| ue.status == "sent" }
    assert ues.any? { |ue| ue.sent_message_id == "resend_1" }
    assert ues.any? { |ue| ue.sent_message_id == "resend_2" }
  end

  test "backfill! resets drip_step for partial deliveries" do
    bf_event, bf_inv = create_backfill_scenario!(drip_step: 3)

    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "sent",
      mailer_class: "EventMailer_drip_1",
      resend_email_id: "resend_1",
      created_at: 10.days.ago
    )

    results = EventEmailSendService.backfill!(bf_event)

    assert_equal 1, results[:confirmed]
    assert_equal 1, results[:reset]
    bf_inv.reload
    assert_equal 1, bf_inv.drip_step
    assert_not_nil bf_inv.next_drip_at
  end

  test "backfill! re-sends drip_1 for zero deliveries" do
    bf_event, _bf_inv = create_backfill_scenario!(drip_step: 1)

    mock_sender = mock("batch_sender")
    mock_sender.expects(:send_batch!).returns({ sent: 1, failed: 0, skipped: 0, errors: [] })
    ResendBatchSender.stubs(:new).returns(mock_sender)

    results = EventEmailSendService.backfill!(bf_event)

    assert_equal 0, results[:confirmed]
    assert_equal 1, results[:resent][:sent]
  end

  test "backfill! skips invitations that already have UserEmail records" do
    bf_event, bf_inv = create_backfill_scenario!(drip_step: 1)
    UserEmail.create!(
      event_invitation: bf_inv,
      user: @user,
      email_type: "event_invitation",
      status: "sent",
      user_context: { "drip_step" => 1 }
    )

    results = EventEmailSendService.backfill!(bf_event)

    assert_equal 0, results[:confirmed]
    assert_equal 0, results[:reset]
  end

  test "backfill! does not resume drips for confirmed invitations" do
    bf_event, bf_inv = create_backfill_scenario!(drip_step: 3, status: "confirmed")

    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "delivered",
      mailer_class: "EventMailer_drip_1",
      resend_email_id: "resend_1",
      created_at: 10.days.ago
    )

    results = EventEmailSendService.backfill!(bf_event)

    assert_equal 1, results[:confirmed]
    assert_equal 0, results[:reset]
    assert_equal 3, bf_inv.reload.drip_step
  end

  test "backfill! returns noop for event with no untracked invitations" do
    bf_event = Event.create!(name: "Empty Backfill Event")

    results = EventEmailSendService.backfill!(bf_event)

    assert_equal 0, results[:confirmed]
    assert_equal 0, results[:reset]
    assert_equal 0, results[:resent][:sent]
  end

  test "backfill! uses earliest delivery event per mailer_class" do
    bf_event, bf_inv = create_backfill_scenario!(drip_step: 1)

    # Two delivery events for same drip step — should use earliest
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "sent",
      mailer_class: "EventMailer_drip_1",
      resend_email_id: "resend_first",
      created_at: 5.days.ago
    )
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "delivered",
      mailer_class: "EventMailer_drip_1",
      resend_email_id: "resend_second",
      created_at: 4.days.ago
    )

    results = EventEmailSendService.backfill!(bf_event)

    assert_equal 1, results[:confirmed]
    ue = UserEmail.find_by(event_invitation: bf_inv, email_type: "event_invitation")
    assert_equal "resend_first", ue.sent_message_id
  end

  private

  # Creates an isolated event + invitation for backfill tests (no fixture interference)
  def create_backfill_scenario!(drip_step:, status: "awaiting_reply")
    event = Event.create!(name: "Backfill Test Event", drip_interval_days: 3)
    invitation = EventInvitation.create!(
      event: event, user: @user, status: status,
      drip_step: drip_step, invited_at: 10.days.ago
    )
    [event, invitation]
  end
end
