require "test_helper"

class ProcessUploadedMediaJobTest < ActiveJob::TestCase
  setup do
    @source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
    @media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloaded,
      metadata: { "source" => "manual_upload" }
    )
    @media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )
  end

  test "is enqueued to high queue" do
    assert_equal "high", ProcessUploadedMediaJob.new.queue_name
  end

  test "can be enqueued with media id" do
    assert_enqueued_with(job: ProcessUploadedMediaJob, args: [@media.id]) do
      ProcessUploadedMediaJob.perform_later(@media.id)
    end
  end

  test "extracts dimensions from image" do
    # Stub MediaTextExtractor to avoid API calls
    MediaTextExtractor.any_instance.stubs(:extract_text).returns(nil)

    ProcessUploadedMediaJob.perform_now(@media.id)

    @media.reload
    assert @media.metadata["width"].present?, "Width should be extracted"
    assert @media.metadata["height"].present?, "Height should be extracted"
  end

  test "runs OCR via MediaTextExtractor" do
    MediaTextExtractor.any_instance.expects(:extract_text).with(@media).once

    ProcessUploadedMediaJob.perform_now(@media.id)
  end

  test "marks media as complete on success" do
    MediaTextExtractor.any_instance.stubs(:extract_text).returns(nil)

    ProcessUploadedMediaJob.perform_now(@media.id)

    @media.reload
    assert_equal "complete", @media.processing_status
  end

  test "updates parent ContentSource with visual description" do
    MediaTextExtractor.any_instance.stubs(:extract_text).with(@media) do |m|
      m.update!(visual_description: "A red image", extracted_text: nil)
    end

    ProcessUploadedMediaJob.perform_now(@media.id)

    @source.reload
    assert_equal "A red image", @source.raw_content
  end

  test "marks media as error on failure" do
    MediaTextExtractor.any_instance.stubs(:extract_text).raises(StandardError.new("OCR failed"))

    ProcessUploadedMediaJob.perform_now(@media.id)

    @media.reload
    assert_equal "error", @media.processing_status
    assert_includes @media.last_error, "OCR failed"
  end

  test "skips non-photo media" do
    video_media = @source.content_media.create!(
      media_type: :video,
      processing_status: :downloaded
    )

    # Should not raise or call OCR
    MediaTextExtractor.any_instance.expects(:extract_text).never

    ProcessUploadedMediaJob.perform_now(video_media.id)
  end

  test "skips media without attached file" do
    detached_media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloaded
    )
    # No file attached

    MediaTextExtractor.any_instance.expects(:extract_text).never

    ProcessUploadedMediaJob.perform_now(detached_media.id)
  end

  test "handles non-existent media gracefully" do
    # Should not raise
    assert_nothing_raised do
      ProcessUploadedMediaJob.perform_now(-1)
    end
  end
end
