require "test_helper"

class PreprocessWebVariantJobTest < ActiveJob::TestCase
  setup do
    @source = ContentSource.create!(
      source_type: :uploaded_image,
      source_url: "upload://#{SecureRandom.uuid}",
      crawl_status: :crawl_complete
    )
  end

  # ─────────────────────────────────────────────────────────
  # Queue configuration
  # ─────────────────────────────────────────────────────────

  test "is enqueued to high_memory queue" do
    assert_equal "high_memory", PreprocessWebVariantJob.new.queue_name
  end

  test "can be enqueued with media id" do
    assert_enqueued_with(job: PreprocessWebVariantJob) do
      PreprocessWebVariantJob.perform_later(123)
    end
  end

  # ─────────────────────────────────────────────────────────
  # Job execution
  # ─────────────────────────────────────────────────────────

  test "calls preprocess_web_variant! on photo media" do
    media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloaded
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    ContentMedia.any_instance.expects(:preprocess_web_variant!).once

    PreprocessWebVariantJob.perform_now(media.id)
  end

  test "skips missing media gracefully" do
    # Should not raise for a non-existent ID
    assert_nothing_raised do
      PreprocessWebVariantJob.perform_now(999_999_999)
    end
  end

  test "skips non-photo media" do
    video = @source.content_media.create!(
      media_type: :video,
      processing_status: :downloaded
    )

    # preprocess_web_variant! returns nil for non-photos (guard clause)
    result = video.preprocess_web_variant!
    assert_nil result, "Should return nil for video media"

    # Job should complete without error
    assert_nothing_raised do
      PreprocessWebVariantJob.perform_now(video.id)
    end
  end

  test "skips media without attached file" do
    media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :pending
    )

    # preprocess_web_variant! guards on attached_file.attached?, returns nil
    result = media.preprocess_web_variant!
    assert_nil result, "Should return nil without attached file"
  end

  # ─────────────────────────────────────────────────────────
  # preprocess_web_variant! method on ContentMedia
  # ─────────────────────────────────────────────────────────

  test "preprocess_web_variant! returns nil for non-photos" do
    media = ContentMedia.new(media_type: :video)
    assert_nil media.preprocess_web_variant!
  end

  test "preprocess_web_variant! returns nil without attached file" do
    media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :pending
    )
    assert_nil media.preprocess_web_variant!
  end

  test "preprocess_web_variant! handles InvariableError gracefully" do
    media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloaded
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    media.attached_file.stubs(:variant).raises(ActiveStorage::InvariableError)
    assert_nil media.preprocess_web_variant!
  end

  test "preprocess_web_variant! handles FileNotFoundError gracefully" do
    media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloaded
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    media.attached_file.stubs(:variant).raises(ActiveStorage::FileNotFoundError)
    assert_nil media.preprocess_web_variant!
  end

  test "preprocess_web_variant! generates variant for JPEG" do
    media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloaded
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    result = media.preprocess_web_variant!
    assert_not_nil result, "Should return the processed variant"
  end

  test "preprocess_web_variant! generates variant for PNG" do
    media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloaded
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.png")),
      filename: "test.png",
      content_type: "image/png"
    )

    result = media.preprocess_web_variant!
    assert_not_nil result, "Should return the processed variant for PNG"
  end

  test "preprocess_web_variant! is idempotent" do
    media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloaded
    )
    media.file.attach(
      io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    first_result = media.preprocess_web_variant!
    second_result = media.preprocess_web_variant!

    assert_not_nil first_result
    assert_not_nil second_result
  end

  # ─────────────────────────────────────────────────────────
  # ActiveStorage::Attachment callback (auto-queuing)
  # ─────────────────────────────────────────────────────────

  test "attaching file to photo ContentMedia enqueues PreprocessWebVariantJob" do
    media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloading
    )

    assert_enqueued_with(job: PreprocessWebVariantJob, args: [media.id]) do
      media.file.attach(
        io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
        filename: "test.jpg",
        content_type: "image/jpeg"
      )
    end
  end

  test "attaching file to video ContentMedia does not enqueue PreprocessWebVariantJob" do
    media = @source.content_media.create!(
      media_type: :video,
      processing_status: :downloading
    )

    assert_no_enqueued_jobs(only: PreprocessWebVariantJob) do
      media.file.attach(
        io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
        filename: "video.mp4",
        content_type: "video/mp4"
      )
    end
  end

  test "attaching file to non-ContentMedia record does not enqueue job" do
    # User has_one_attached :avatar — should NOT trigger our callback
    # Just verify the callback guard clause works for non-ContentMedia records
    assert_no_enqueued_jobs(only: PreprocessWebVariantJob) do
      user = users(:regular_user)
      user.avatar.attach(
        io: File.open(Rails.root.join("test/fixtures/files/test_image.jpg")),
        filename: "avatar.jpg",
        content_type: "image/jpeg"
      )
    end
  end

  test "attaching PNG file to photo ContentMedia enqueues PreprocessWebVariantJob" do
    media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloading
    )

    assert_enqueued_with(job: PreprocessWebVariantJob, args: [media.id]) do
      media.file.attach(
        io: File.open(Rails.root.join("test/fixtures/files/test_image.png")),
        filename: "test.png",
        content_type: "image/png"
      )
    end
  end
end
