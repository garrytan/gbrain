require "test_helper"

class ProcessEmailAttachmentsJobTest < ActiveJob::TestCase
  setup do
    @reply = user_replies(:processed_reply)
    @reply.update!(resend_email_id: "resend_email_123")

    @attachment = EmailAttachment.create!(
      user_reply: @reply,
      resend_attachment_id: "att_job_test_1",
      filename: "screenshot.png",
      content_type: "image/png"
    )

    # Stub Resend API — returns download_url + size
    Resend::Emails::Receiving::Attachments.stubs(:get).returns({
      "id" => "att_job_test_1",
      "download_url" => "https://resend-attachments.example.com/file.png",
      "size" => 50_000,
      "filename" => "screenshot.png",
      "content_type" => "image/png"
    })

    # Stub HTTP download — job uses Net::HTTP.start { http.request(...) } (socket-level timeouts).
    # Use a real Net::HTTPOK so case/when matching works.
    mock_response = Net::HTTPOK.new("1.1", "200", "OK")
    mock_response.stubs(:body).returns("fake_image_data")
    mock_http = mock("http")
    mock_http.stubs(:request).returns(mock_response)
    Net::HTTP.stubs(:start).yields(mock_http).returns(mock_response)

    # Stub MediaTextExtractor.analyze_image
    MediaTextExtractor.stubs(:analyze_image).returns({
      visual_description: "A screenshot of a zoning map",
      extracted_text: "Max Height: 65 ft"
    })
  end

  # ============================================
  # Happy path
  # ============================================

  test "downloads file, attaches to S3, runs OCR, marks complete, chains to ProcessUserReplyJob" do
    assert_enqueued_with(job: ProcessUserReplyJob, args: [@reply.id]) do
      ProcessEmailAttachmentsJob.perform_now(@reply.id)
    end

    @attachment.reload
    assert_equal "complete", @attachment.processing_status
    assert @attachment.file.attached?
    assert_equal "A screenshot of a zoning map", @attachment.visual_description
    assert_equal "Max Height: 65 ft", @attachment.extracted_text
    assert_equal 15, @attachment.byte_size  # "fake_image_data".bytesize
    assert_not_nil @attachment.processed_at
  end

  # ============================================
  # Skips non-images for OCR
  # ============================================

  test "skips OCR for non-image attachments" do
    @attachment.update!(content_type: "application/pdf", filename: "doc.pdf")

    ProcessEmailAttachmentsJob.perform_now(@reply.id)

    @attachment.reload
    assert_equal "complete", @attachment.processing_status
    assert @attachment.file.attached?
    assert_nil @attachment.visual_description
    assert_nil @attachment.extracted_text
    # Should NOT call analyze_image
    MediaTextExtractor.expects(:analyze_image).never
  end

  # ============================================
  # Skips attachments > 25MB
  # ============================================

  test "skips attachments exceeding size limit" do
    Resend::Emails::Receiving::Attachments.stubs(:get).returns({
      "id" => "att_job_test_1",
      "download_url" => "https://example.com/huge.zip",
      "size" => 30.megabytes,
      "filename" => "huge.zip",
      "content_type" => "application/zip"
    })

    ProcessEmailAttachmentsJob.perform_now(@reply.id)

    @attachment.reload
    assert_equal "complete", @attachment.processing_status  # Intentional skip, not error
    assert_not @attachment.file.attached?  # Should not have downloaded
  end

  # ============================================
  # Error handling
  # ============================================

  test "marks error on download failure and continues" do
    Resend::Emails::Receiving::Attachments.stubs(:get).raises(RuntimeError.new("API timeout"))

    assert_enqueued_with(job: ProcessUserReplyJob, args: [@reply.id]) do
      ProcessEmailAttachmentsJob.perform_now(@reply.id)
    end

    @attachment.reload
    assert_equal "error", @attachment.processing_status
    assert_equal 1, @attachment.error_count
    assert_includes @attachment.last_error, "API timeout"
  end

  # ============================================
  # Chains to ProcessUserReplyJob
  # ============================================

  test "chains to ProcessUserReplyJob after completion" do
    assert_enqueued_with(job: ProcessUserReplyJob, args: [@reply.id]) do
      ProcessEmailAttachmentsJob.perform_now(@reply.id)
    end
  end

  test "does not chain if reply has no user" do
    @reply.update_columns(user_id: nil)

    assert_no_enqueued_jobs(only: ProcessUserReplyJob) do
      ProcessEmailAttachmentsJob.perform_now(@reply.id)
    end
  end

  # ============================================
  # Idempotent
  # ============================================

  test "skips already complete attachments" do
    @attachment.update!(processing_status: "complete")

    # Should not attempt download
    Resend::Emails::Receiving::Attachments.expects(:get).never
    ProcessEmailAttachmentsJob.perform_now(@reply.id)
  end

  # ============================================
  # Missing reply
  # ============================================

  test "returns early for nonexistent reply" do
    assert_nothing_raised do
      ProcessEmailAttachmentsJob.perform_now(999_999_999)
    end
  end
end
