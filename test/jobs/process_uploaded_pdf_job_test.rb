require "test_helper"

class ProcessUploadedPdfJobTest < ActiveJob::TestCase
  setup do
    @source = ContentSource.create!(
      source_type: :pdf_document,
      source_url: "upload://#{SecureRandom.uuid}",
      title: "Test PDF",
      crawl_status: :crawl_pending
    )
    @media = @source.content_media.create!(
      media_type: :pdf_page,
      processing_status: :downloaded,
      metadata: { "source" => "manual_upload" }
    )
    @media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.pdf",
      content_type: "application/pdf"
    )
  end

  test "is enqueued to high_memory queue" do
    assert_equal "high_memory", ProcessUploadedPdfJob.new.queue_name
  end

  test "calls PdfHostingService" do
    PdfHostingService.any_instance.expects(:host!).once
    PdfExtractionService.any_instance.stubs(:extract!)

    ProcessUploadedPdfJob.perform_now(@media.id)
  end

  test "calls PdfExtractionService" do
    PdfHostingService.any_instance.stubs(:host!)
    PdfExtractionService.any_instance.expects(:extract!).once

    ProcessUploadedPdfJob.perform_now(@media.id)
  end

  test "updates processing_status to complete" do
    PdfHostingService.any_instance.stubs(:host!)
    PdfExtractionService.any_instance.stubs(:extract!)

    ProcessUploadedPdfJob.perform_now(@media.id)

    @media.reload
    assert_equal "complete", @media.processing_status
  end

  test "updates media with extracted text from source" do
    PdfHostingService.any_instance.stubs(:host!)
    # Pre-set raw_content on source so the job can pick it up after extraction
    @source.update!(raw_content: "Extracted PDF text content here")
    PdfExtractionService.any_instance.stubs(:extract!)

    ProcessUploadedPdfJob.perform_now(@media.id)

    @media.reload
    assert @media.extracted_text.present?, "extracted_text should be set"
    assert_includes @media.extracted_text, "Extracted PDF text content"
  end

  test "handles PdfHostingService errors gracefully" do
    PdfHostingService.any_instance.stubs(:host!).raises(StandardError.new("S3 upload failed"))
    PdfExtractionService.any_instance.stubs(:extract!)

    # Should not raise — hosting failure is non-fatal
    assert_nothing_raised do
      ProcessUploadedPdfJob.perform_now(@media.id)
    end

    @media.reload
    assert_equal "complete", @media.processing_status
  end

  test "handles PdfExtractionService errors gracefully" do
    PdfHostingService.any_instance.stubs(:host!)
    PdfExtractionService.any_instance.stubs(:extract!).raises(StandardError.new("OCR failed"))

    # Should not raise — extraction failure is non-fatal
    assert_nothing_raised do
      ProcessUploadedPdfJob.perform_now(@media.id)
    end

    @media.reload
    assert_equal "complete", @media.processing_status
  end

  test "handles non-existent media gracefully" do
    assert_nothing_raised do
      ProcessUploadedPdfJob.perform_now(-1)
    end
  end

  test "skips media without attached file" do
    detached_media = @source.content_media.create!(
      media_type: :pdf_page,
      processing_status: :downloaded
    )
    # No file attached

    PdfHostingService.any_instance.expects(:host!).never
    PdfExtractionService.any_instance.expects(:extract!).never

    ProcessUploadedPdfJob.perform_now(detached_media.id)
  end

  test "sets processing_ocr status before extraction" do
    PdfHostingService.any_instance.stubs(:host!)

    # Capture the status during extraction using expects with a block
    extraction_saw_status = nil
    PdfExtractionService.any_instance.stubs(:extract!).with do
      @media.reload
      extraction_saw_status = @media.processing_status
      true
    end

    ProcessUploadedPdfJob.perform_now(@media.id)

    assert_equal "processing_ocr", extraction_saw_status
  end
end
