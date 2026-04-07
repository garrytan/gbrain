require "test_helper"

class GenerateCaptionJobTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @media = content_media(:california_forever_newspaper_ad)
    @cache_key = "ai_caption:#{@post.id}:#{SecureRandom.hex(8)}"
    @old_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
  end

  teardown do
    Rails.cache = @old_cache
  end

  test "uses default queue" do
    assert_equal "default", GenerateCaptionJob.new.queue_name
  end

  test "writes success result to cache" do
    ImageCaptionService.any_instance.stubs(:generate).returns("A great caption")

    GenerateCaptionJob.perform_now(@post.id, @media.id, @cache_key)

    result = Rails.cache.read(@cache_key)
    assert_equal "ready", result[:status]
    assert_equal "A great caption", result[:caption]
  end

  test "writes error to cache on RecordNotFound" do
    GenerateCaptionJob.perform_now(999_999, @media.id, @cache_key)

    result = Rails.cache.read(@cache_key)
    assert_equal "error", result[:status]
    assert_equal "Record not found", result[:error]
  end

  test "writes error to cache on generic failure" do
    ImageCaptionService.any_instance.stubs(:generate).raises(StandardError, "LLM timeout")

    GenerateCaptionJob.perform_now(@post.id, @media.id, @cache_key)

    result = Rails.cache.read(@cache_key)
    assert_equal "error", result[:status]
    assert_equal "LLM timeout", result[:error]
  end

  test "passes section_text to service" do
    ImageCaptionService.any_instance.expects(:generate).once.returns("caption")

    GenerateCaptionJob.perform_now(@post.id, @media.id, @cache_key, section_text: "Housing section")

    result = Rails.cache.read(@cache_key)
    assert_equal "ready", result[:status]
  end

  test "does not raise on any error" do
    ImageCaptionService.any_instance.stubs(:generate).raises(RuntimeError, "unexpected")

    assert_nothing_raised do
      GenerateCaptionJob.perform_now(@post.id, @media.id, @cache_key)
    end
  end
end
