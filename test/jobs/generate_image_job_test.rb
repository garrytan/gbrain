require "test_helper"

class GenerateImageJobTest < ActiveSupport::TestCase
  setup do
    @source = ContentSource.create!(
      source_type: :ai_generated_image,
      source_url: "ai-image://#{SecureRandom.uuid}",
      title: "Test AI image",
      crawl_status: :crawl_complete
    )
    @media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :downloading,
      metadata: { "source" => "ai_generated" }
    )
  end

  test "calls service and completes without error" do
    ImageGenerationService.any_instance.expects(:generate!).once
    @media.update!(processing_status: :downloading)

    GenerateImageJob.perform_now(@media.id, "test concept")
  end

  test "content policy error marks media with error type" do
    ImageGenerationService.any_instance.stubs(:generate!).raises(
      ImageGenerationService::ContentPolicyError.new("Blocked by safety system")
    )

    GenerateImageJob.perform_now(@media.id, "political concept")

    @media.reload
    assert_equal "content_policy", @media.metadata["generation_error_type"]
    assert_equal "error", @media.processing_status
    assert_match(/Blocked by safety/, @media.last_error)
  end

  test "generic error marks media with error status" do
    ImageGenerationService.any_instance.stubs(:generate!).raises(
      RuntimeError.new("Network timeout")
    )

    GenerateImageJob.perform_now(@media.id, "test concept")

    @media.reload
    assert_equal "error", @media.processing_status
    assert_match(/Network timeout/, @media.last_error)
    assert_nil @media.metadata["generation_error_type"]
  end

  test "handles media not found gracefully" do
    # Should not raise, just log
    assert_nothing_raised do
      GenerateImageJob.perform_now(999_999_999, "test concept")
    end
  end
end
