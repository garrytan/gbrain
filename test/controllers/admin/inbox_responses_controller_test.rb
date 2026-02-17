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

  # ─── approve ─────────────────────────────────────────────────────

  test "approve sets status to approved and enqueues SendResponseJob" do
    SendResponseJob.expects(:perform_later).with(@inbox_response.id).once

    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @inbox_response.reload
    assert_equal "approved", @inbox_response.status
    assert @inbox_response.approved_at.present?
  end

  test "approve with edited final_body saves edits and computes diff" do
    SendResponseJob.expects(:perform_later).with(@inbox_response.id).once

    post approve_admin_inbox_response_path(@inbox_response), params: {
      final_body: "Edited response for approve"
    }, as: :json

    assert_response :success
    @inbox_response.reload
    assert_equal "Edited response for approve", @inbox_response.final_body
    assert @inbox_response.diff.present?
  end

  test "approve updates reply inbox_status to responded" do
    SendResponseJob.expects(:perform_later).with(@inbox_response.id).once

    post approve_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @reply.reload
    assert_equal "responded", @reply.inbox_status
  end

  # ─── skip ────────────────────────────────────────────────────────

  test "skip marks reply as skipped with admin_read_at" do
    post skip_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    @reply.reload
    assert_equal "skipped", @reply.inbox_status
    assert @reply.admin_read_at.present?
  end

  # ─── regenerate ──────────────────────────────────────────────────

  test "regenerate destroys response and queues GenerateResponseJob" do
    GenerateResponseJob.expects(:perform_later).with(@reply.id).once

    post regenerate_admin_inbox_response_path(@inbox_response), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "regenerating", data["status"]
    assert_not UserEmail.exists?(@inbox_response.id)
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
