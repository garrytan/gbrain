require "test_helper"

class Admin::InboxResponsesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @reply = user_replies(:response_source_reply_one)
    @inbox_response = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Thanks for your thoughts on the housing bill! Really appreciate your support.",
      in_response_to_reply: @reply
    )
  end

  # ─── show ────────────────────────────────────────────────────────

  test "show returns response JSON" do
    get admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal @inbox_response.id, data["id"]
    assert_equal "generated", data["status"]
    assert_equal @inbox_response.generated_body, data["generated_body"]
  end

  # ─── update ──────────────────────────────────────────────────────

  test "update saves final_body and computes diff" do
    patch admin_inbox_response_path(@inbox_response), params: {
      final_body: "Revised response body"
    }, as: :json

    assert_response :success
    @inbox_response.reload
    assert_equal "Revised response body", @inbox_response.final_body
    assert @inbox_response.diff.present?, "Expected diff to be computed"
  end

  # ─── approve (queue only — does NOT send) ──────────────────────

  test "approve queues response without sending" do
    SendResponseJob.expects(:perform_later).never

    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal "approved", @inbox_response.status
    assert @inbox_response.approved_at.present?
  end

  test "approve sets reply inbox_status to approved" do
    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @reply.reload
    assert_equal "approved", @reply.inbox_status
  end

  test "approve with edited final_body saves edits and computes diff" do
    post approve_admin_inbox_response_path(@inbox_response), params: {
      final_body: "Edited response for approve"
    }, as: :json

    assert_response :success
    @inbox_response.reload
    assert_equal "Edited response for approve", @inbox_response.final_body
    assert @inbox_response.diff.present?
  end

  # ─── send_single (approve + send immediately) ─────────────────

  test "send_single approves and enqueues SendResponseJob" do
    SendResponseJob.expects(:perform_later).with(@inbox_response.id).once

    post send_single_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal "approved", @inbox_response.status
    assert @inbox_response.approved_at.present?

    data = JSON.parse(response.body)
    assert_equal true, data["sent"]
  end

  test "send_single sets reply inbox_status to responded" do
    SendResponseJob.expects(:perform_later).with(@inbox_response.id).once

    post send_single_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @reply.reload
    assert_equal "responded", @reply.inbox_status
  end

  test "send_single with final_body saves edits" do
    SendResponseJob.expects(:perform_later).with(@inbox_response.id).once

    post send_single_admin_inbox_response_path(@inbox_response), params: {
      final_body: "Edited before sending"
    }, as: :json

    assert_response :success
    @inbox_response.reload
    assert_equal "Edited before sending", @inbox_response.final_body
  end

  # ─── skip ────────────────────────────────────────────────────────

  test "skip marks reply as skipped with admin_read_at" do
    post skip_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @reply.reload
    assert_equal "skipped", @reply.inbox_status
    assert @reply.admin_read_at.present?
  end

  # ─── unskip ──────────────────────────────────────────────────────

  test "unskip sets reply back to needs_review" do
    @reply.update!(inbox_status: "skipped")

    post unskip_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @reply.reload
    assert_equal "needs_review", @reply.inbox_status
  end

  test "unskip resets approved response back to generated" do
    @inbox_response.update!(status: "approved", approved_at: Time.current)
    @reply.update!(inbox_status: "approved")

    post unskip_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal "generated", @inbox_response.status
    assert_nil @inbox_response.approved_at

    @reply.reload
    assert_equal "needs_review", @reply.inbox_status
  end

  # ─── unapprove ──────────────────────────────────────────────────

  test "unapprove resets status to generated and clears approved_at" do
    @inbox_response.update!(status: "approved", approved_at: Time.current)
    @reply.update!(inbox_status: "approved")

    post unapprove_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal "generated", @inbox_response.status
    assert_nil @inbox_response.approved_at

    @reply.reload
    assert_equal "needs_review", @reply.inbox_status
  end

  test "unapprove rejects non-approved response" do
    assert_equal "generated", @inbox_response.status

    post unapprove_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity

    data = JSON.parse(response.body)
    assert data["error"].include?("Cannot unapprove")
  end

  # ─── update (auto-save, all fields) ────────────────────────────

  test "update saves all editable fields via apply_edits" do
    patch admin_inbox_response_path(@inbox_response), params: {
      final_body: "Auto-saved body",
      final_to: ["alt@example.com"],
      final_cc: ["cc@example.com"],
      final_subject: "New subject"
    }, as: :json

    assert_response :success
    @inbox_response.reload
    assert_equal "Auto-saved body", @inbox_response.final_body
    assert_equal ["alt@example.com"], @inbox_response.final_to
    assert_equal ["cc@example.com"], @inbox_response.final_cc
    assert_equal "New subject", @inbox_response.final_subject
    assert @inbox_response.diff.present?, "Expected diff to be computed"
  end

  # ─── regenerate ──────────────────────────────────────────────────

  test "regenerate destroys response and queues GenerateResponseJob" do
    GenerateResponseJob.expects(:perform_later).with(@reply.id, instructions: nil).once

    post regenerate_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "regenerating", data["status"]
    assert_not UserEmail.exists?(@inbox_response.id)
  end

  test "regenerate passes instructions to GenerateResponseJob" do
    GenerateResponseJob.expects(:perform_later).with(@reply.id, instructions: "Make it shorter").once

    post regenerate_admin_inbox_response_path(@inbox_response),
      params: { instructions: "Make it shorter" }, as: :json
    assert_response :success
  end

  # ─── approve with recipient fields ─────────────────────────────

  test "approve with final_to/cc/bcc/subject saves all fields" do
    post approve_admin_inbox_response_path(@inbox_response), params: {
      final_to: ["other@example.com"],
      final_cc: ["cc@example.com"],
      final_bcc: ["bcc@example.com"],
      final_subject: "Custom subject"
    }, as: :json

    assert_response :success
    @inbox_response.reload
    assert_equal ["other@example.com"], @inbox_response.final_to
    assert_equal ["cc@example.com"], @inbox_response.final_cc
    assert_equal ["bcc@example.com"], @inbox_response.final_bcc
    assert_equal "Custom subject", @inbox_response.final_subject
    assert_equal "approved", @inbox_response.status
  end

  # ─── send_single with recipient fields ─────────────────────────

  test "send_single with final_to/cc/bcc/subject saves all fields" do
    SendResponseJob.expects(:perform_later).with(@inbox_response.id).once

    post send_single_admin_inbox_response_path(@inbox_response), params: {
      final_to: ["alt@example.com"],
      final_cc: ["cc2@example.com"],
      final_bcc: ["bcc2@example.com"],
      final_subject: "Another subject"
    }, as: :json

    assert_response :success
    @inbox_response.reload
    assert_equal ["alt@example.com"], @inbox_response.final_to
    assert_equal ["cc2@example.com"], @inbox_response.final_cc
    assert_equal ["bcc2@example.com"], @inbox_response.final_bcc
    assert_equal "Another subject", @inbox_response.final_subject
  end

  # ─── edited_by tracking ──────────────────────────────────────────

  test "approve sets edited_by to current admin" do
    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal @admin, @inbox_response.edited_by
  end

  test "send_single sets edited_by to current admin" do
    post send_single_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal @admin, @inbox_response.edited_by
  end

  test "update does not set edited_by" do
    patch admin_inbox_response_path(@inbox_response), params: {
      final_body: "Auto-saved edit"
    }, as: :json
    assert_response :success

    @inbox_response.reload
    assert_nil @inbox_response.edited_by
  end

  # ─── ExtractAdminEditMemoriesJob enqueue ─────────────────────────

  test "approve enqueues ExtractAdminEditMemoriesJob" do
    assert_enqueued_with(job: ExtractAdminEditMemoriesJob, args: [@inbox_response.id]) do
      post approve_admin_inbox_response_path(@inbox_response), as: :json
    end
  end

  test "send_single enqueues ExtractAdminEditMemoriesJob" do
    assert_enqueued_with(job: ExtractAdminEditMemoriesJob, args: [@inbox_response.id]) do
      post send_single_admin_inbox_response_path(@inbox_response), as: :json
    end
  end

  # ─── send_single 422 from-address validation ──────────────────────

  test "send_single returns 422 when admin email not @garryslist.org" do
    non_garryslist_admin = User.create!(
      email_address: "admin@gmail.com",
      password: "password",
      name: "Outside Admin",
      admin: true,
      accepted_tos_at: Time.current
    )
    sign_out
    sign_in_as(non_garryslist_admin)

    post send_single_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity

    data = JSON.parse(response.body)
    assert_includes data["error"], "not a @garryslist.org address"
  end

  # ─── show includes can_send ────────────────────────────────────────

  test "show includes can_send true for garryslist admin" do
    get admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal true, data["can_send"]
    assert_nil data["from_address_warning"]
  end

  test "show includes can_send false for non-garryslist admin" do
    non_garryslist_admin = User.create!(
      email_address: "admin@gmail.com",
      password: "password",
      name: "Outside Admin",
      admin: true,
      accepted_tos_at: Time.current
    )
    sign_out
    sign_in_as(non_garryslist_admin)

    get admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal false, data["can_send"]
    assert_includes data["from_address_warning"], "not @garryslist.org"
  end

  # ─── signoff resolution ──────────────────────────────────────────

  test "show resolves signoff placeholder to admin full name + Garryslist.org" do
    @inbox_response.update!(generated_body: "Great question.\n\n{{signoff}}")

    get admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_includes data["generated_body"], "-#{@admin.name}\nGarryslist.org"
    refute_includes data["generated_body"], "{{signoff}}"
  end

  test "approve resolves signoff in final_body" do
    @inbox_response.update!(generated_body: "Hello!\n\n{{signoff}}")

    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal "Hello!\n\n-#{@admin.name}\nGarryslist.org", @inbox_response.final_body
    assert_equal "Hello!\n\n{{signoff}}", @inbox_response.generated_body
  end

  test "send_single resolves signoff in final_body" do
    @inbox_response.update!(generated_body: "Hello!\n\n{{signoff}}")

    post send_single_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal "Hello!\n\n-#{@admin.name}\nGarryslist.org", @inbox_response.final_body
  end

  test "different admin gets different signoff" do
    shaudi = User.create!(
      email_address: "shaudi@garryslist.org",
      password: "password",
      name: "Shaudi Sakhizadeh",
      admin: true,
      accepted_tos_at: Time.current
    )
    sign_out
    sign_in_as(shaudi)

    @inbox_response.update!(generated_body: "Great question.\n\n{{signoff}}")

    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal "Great question.\n\n-#{shaudi.name}\nGarryslist.org", @inbox_response.final_body
  end

  test "approve with manual signoff leaves body unchanged" do
    @inbox_response.update!(
      generated_body: "Original draft.\n\n{{signoff}}",
      final_body: "Edited by admin.\n\n-Shaudi"
    )

    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal "Edited by admin.\n\n-Shaudi", @inbox_response.final_body
  end

  # ─── State guards (prevent modifying immutable emails) ────────────

  test "approve rejects sent email" do
    @inbox_response.update_columns(status: "sent", sent_at: Time.current)

    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity

    data = JSON.parse(response.body)
    assert_includes data["error"], "sent"
  end

  test "approve rejects sending email" do
    @inbox_response.update_columns(status: "sending")

    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity
  end

  test "approve rejects bounced email" do
    @inbox_response.update_columns(status: "bounced")

    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity
  end

  test "approve allows failed email (admin re-approve path)" do
    @inbox_response.update_columns(status: "failed", error_message: "Previous failure")

    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal "approved", @inbox_response.status
  end

  test "send_single rejects sent email" do
    @inbox_response.update_columns(status: "sent", sent_at: Time.current)

    post send_single_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity
  end

  test "send_single rejects sending email" do
    @inbox_response.update_columns(status: "sending")

    post send_single_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity
  end

  test "skip rejects sent email" do
    @inbox_response.update_columns(status: "sent", sent_at: Time.current)

    post skip_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity
  end

  test "skip rejects sending email" do
    @inbox_response.update_columns(status: "sending")

    post skip_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity
  end

  test "regenerate rejects sent email" do
    @inbox_response.update_columns(status: "sent", sent_at: Time.current)

    post regenerate_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity
  end

  test "regenerate rejects sending email" do
    @inbox_response.update_columns(status: "sending")

    post regenerate_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :unprocessable_entity
  end

  # ─── reminder type support ────────────────────────────────────────

  test "skip works for reminder type (marks response as skipped)" do
    reminder = UserEmail.create!(
      user: users(:verified_user),
      email_type: "reminder",
      status: "generated",
      generated_body: "Just following up on our conversation!",
      reminder_for_email_id: @inbox_response.id
    )

    post skip_admin_inbox_response_path(reminder), as: :json
    assert_response :success

    reminder.reload
    assert_equal "skipped", reminder.status
  end

  test "unskip works for reminder type" do
    reminder = UserEmail.create!(
      user: users(:verified_user),
      email_type: "reminder",
      status: "skipped",
      generated_body: "Just following up on our conversation!",
      reminder_for_email_id: @inbox_response.id
    )

    post unskip_admin_inbox_response_path(reminder), as: :json
    assert_response :success

    reminder.reload
    assert_equal "generated", reminder.status
  end

  test "send_single works for reminder type" do
    reminder = UserEmail.create!(
      user: users(:verified_user),
      email_type: "reminder",
      status: "generated",
      generated_body: "Just following up on our conversation!",
      reminder_for_email_id: @inbox_response.id
    )

    SendResponseJob.expects(:perform_later).with(reminder.id).once

    post send_single_admin_inbox_response_path(reminder), as: :json
    assert_response :success

    reminder.reload
    assert_equal "approved", reminder.status
    assert reminder.approved_at.present?

    data = JSON.parse(response.body)
    assert_equal true, data["sent"]
  end

  test "regenerate destroys reminder and creates new one with GenerateReminderJob" do
    # Source email must be "sent" to be a valid reminder target
    @inbox_response.update!(status: "sent")
    reminder = UserEmail.create!(
      user: users(:verified_user),
      email_type: "reminder",
      status: "generated",
      generated_body: "Just following up on our conversation!",
      reminder_for_email_id: @inbox_response.id,
      conversation_id: @inbox_response.conversation_id
    )
    old_id = reminder.id

    assert_enqueued_with(job: GenerateReminderJob) do
      post regenerate_admin_inbox_response_path(reminder), as: :json
    end
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "regenerating", data["status"]
    assert_not UserEmail.exists?(old_id), "Old reminder should be destroyed"

    new_reminder = UserEmail.find(data["reminder_id"])
    assert_equal "reminder", new_reminder.email_type
    assert_equal "generating", new_reminder.status
    assert_equal @inbox_response.id, new_reminder.reminder_for_email_id
    assert_equal @inbox_response.conversation_id, new_reminder.conversation_id
  end

  test "regenerate preserves reminder recipient overrides" do
    @inbox_response.update!(status: "sent")
    reminder = UserEmail.create!(
      user: users(:verified_user),
      email_type: "reminder",
      status: "generated",
      generated_body: "Following up!",
      reminder_for_email_id: @inbox_response.id,
      conversation_id: @inbox_response.conversation_id,
      final_to: ["custom@example.com"],
      final_cc: ["cc@example.com"]
    )

    post regenerate_admin_inbox_response_path(reminder), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    new_reminder = UserEmail.find(data["reminder_id"])
    assert_equal ["custom@example.com"], new_reminder.final_to
    assert_equal ["cc@example.com"], new_reminder.final_cc
  end

  test "regenerate handles concurrent RecordNotUnique gracefully" do
    @inbox_response.update!(status: "sent")
    reminder = UserEmail.create!(
      user: users(:verified_user),
      email_type: "reminder",
      status: "generated",
      generated_body: "Following up!",
      reminder_for_email_id: @inbox_response.id,
      conversation_id: @inbox_response.conversation_id
    )

    # Simulate race: wrap create! to raise RecordNotUnique after destroy
    original_create = UserEmail.method(:create!)
    raises_once = true
    UserEmail.define_singleton_method(:create!) do |**kwargs|
      if raises_once && kwargs[:email_type] == "reminder"
        raises_once = false
        raise ActiveRecord::RecordNotUnique.new("duplicate")
      end
      original_create.call(**kwargs)
    end

    post regenerate_admin_inbox_response_path(reminder), as: :json
    assert_response :unprocessable_entity

    data = JSON.parse(response.body)
    assert_equal "already_exists", data["status"]
  ensure
    # Restore original method
    UserEmail.singleton_class.remove_method(:create!) if UserEmail.singleton_class.method_defined?(:create!, false)
  end

  # ─── auth guard ──────────────────────────────────────────────────

  test "non-admin user is rejected" do
    response_id = @inbox_response.id
    sign_out
    sign_in_as(users(:verified_user))

    get admin_inbox_response_path(response_id), as: :json
    assert_response :redirect
  end
end
