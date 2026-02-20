require "test_helper"

class EmailAttachmentTest < ActiveSupport::TestCase
  setup do
    @reply = user_replies(:processed_reply)
  end

  # ============================================
  # Validations
  # ============================================

  test "validates required fields" do
    attachment = EmailAttachment.new
    assert_not attachment.valid?
    assert_includes attachment.errors[:user_reply], "must exist"
    assert_includes attachment.errors[:resend_attachment_id], "can't be blank"
    assert_includes attachment.errors[:filename], "can't be blank"
    assert_includes attachment.errors[:content_type], "can't be blank"
  end

  test "validates resend_attachment_id uniqueness" do
    EmailAttachment.create!(
      user_reply: @reply,
      resend_attachment_id: "att_unique_1",
      filename: "first.png",
      content_type: "image/png"
    )

    duplicate = EmailAttachment.new(
      user_reply: @reply,
      resend_attachment_id: "att_unique_1",
      filename: "second.png",
      content_type: "image/png"
    )
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:resend_attachment_id], "has already been taken"
  end

  test "validates processing_status inclusion" do
    attachment = EmailAttachment.new(
      user_reply: @reply,
      resend_attachment_id: "att_status_test",
      filename: "test.png",
      content_type: "image/png",
      processing_status: "bogus"
    )
    assert_not attachment.valid?
    assert_includes attachment.errors[:processing_status], "is not included in the list"
  end

  # ============================================
  # Type helpers
  # ============================================

  test "image? returns true for image content types" do
    att = EmailAttachment.new(content_type: "image/png")
    assert att.image?

    att.content_type = "image/jpeg"
    assert att.image?

    att.content_type = "application/pdf"
    assert_not att.image?
  end

  test "pdf? returns true for PDF content type" do
    att = EmailAttachment.new(content_type: "application/pdf")
    assert att.pdf?

    att.content_type = "image/png"
    assert_not att.pdf?
  end

  # ============================================
  # prompt_description
  # ============================================

  test "prompt_description with visual_description and extracted_text" do
    att = EmailAttachment.new(
      filename: "zoning_map.png",
      content_type: "image/png",
      visual_description: "A zoning map of Oakland",
      extracted_text: "Max Height: 65 ft"
    )

    desc = att.prompt_description
    assert_includes desc, "zoning_map.png: A zoning map of Oakland"
    assert_includes desc, "Text in image: Max Height: 65 ft"
  end

  test "prompt_description with only visual_description" do
    att = EmailAttachment.new(
      filename: "photo.jpg",
      content_type: "image/jpeg",
      visual_description: "A photo of city hall"
    )

    desc = att.prompt_description
    assert_equal "photo.jpg: A photo of city hall", desc
  end

  test "prompt_description with only extracted_text" do
    att = EmailAttachment.new(
      filename: "document.png",
      content_type: "image/png",
      extracted_text: "Meeting agenda for Tuesday"
    )

    desc = att.prompt_description
    assert_equal "document.png: contains text: Meeting agenda for Tuesday", desc
  end

  test "prompt_description with neither description" do
    att = EmailAttachment.new(
      filename: "report.pdf",
      content_type: "application/pdf"
    )

    desc = att.prompt_description
    assert_equal "report.pdf (application/pdf)", desc
  end

  test "prompt_description truncates long extracted_text" do
    att = EmailAttachment.new(
      filename: "long.png",
      content_type: "image/png",
      visual_description: "A document",
      extracted_text: "x" * 1000
    )

    desc = att.prompt_description
    assert_operator desc.length, :<, 1000
  end

  # ============================================
  # Status transitions
  # ============================================

  test "status transitions work" do
    att = EmailAttachment.create!(
      user_reply: @reply,
      resend_attachment_id: "att_status_trans",
      filename: "test.png",
      content_type: "image/png"
    )
    assert_equal "pending", att.processing_status

    att.mark_downloading!
    assert_equal "downloading", att.reload.processing_status

    att.mark_processing!
    assert_equal "processing", att.reload.processing_status

    att.mark_complete!
    assert_equal "complete", att.reload.processing_status
    assert_not_nil att.processed_at
  end

  test "mark_error! increments error_count and stores error" do
    att = EmailAttachment.create!(
      user_reply: @reply,
      resend_attachment_id: "att_err_test",
      filename: "test.png",
      content_type: "image/png"
    )

    att.mark_error!(RuntimeError.new("download failed"))
    att.reload

    assert_equal "error", att.processing_status
    assert_equal 1, att.error_count
    assert_includes att.last_error, "download failed"
  end

  test "retriable? returns false after MAX_RETRIES" do
    att = EmailAttachment.new(error_count: 2)
    assert att.retriable?

    att.error_count = 3
    assert_not att.retriable?
  end

  # ============================================
  # Scopes
  # ============================================

  test "needs_processing scope includes pending and retriable errors" do
    att_pending = EmailAttachment.create!(
      user_reply: @reply,
      resend_attachment_id: "att_scope_pending",
      filename: "a.png",
      content_type: "image/png",
      processing_status: "pending"
    )

    att_error_retriable = EmailAttachment.create!(
      user_reply: @reply,
      resend_attachment_id: "att_scope_error",
      filename: "b.png",
      content_type: "image/png",
      processing_status: "error",
      error_count: 1
    )

    att_error_exhausted = EmailAttachment.create!(
      user_reply: @reply,
      resend_attachment_id: "att_scope_exhausted",
      filename: "c.png",
      content_type: "image/png",
      processing_status: "error",
      error_count: 3
    )

    att_complete = EmailAttachment.create!(
      user_reply: @reply,
      resend_attachment_id: "att_scope_complete",
      filename: "d.png",
      content_type: "image/png",
      processing_status: "complete"
    )

    results = EmailAttachment.needs_processing
    assert_includes results, att_pending
    assert_includes results, att_error_retriable
    assert_not_includes results, att_error_exhausted
    assert_not_includes results, att_complete
  end

  # ============================================
  # Association
  # ============================================

  test "belongs_to user_reply with dependent destroy" do
    att = EmailAttachment.create!(
      user_reply: @reply,
      resend_attachment_id: "att_assoc_test",
      filename: "test.png",
      content_type: "image/png"
    )

    assert_equal @reply, att.user_reply
    assert_includes @reply.email_attachments.reload, att
  end
end
