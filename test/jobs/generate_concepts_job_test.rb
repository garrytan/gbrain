require "test_helper"

class GenerateConceptsJobTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @post.content = ActionText::Content.new("Test content for concepts.")
    @post.save!
    @cache_key = "ai_concepts:#{@post.id}:#{SecureRandom.hex(8)}"

    # Use memory store so cache writes actually persist (test env defaults to :null_store)
    @original_cache = Rails.cache
    @memory_cache = ActiveSupport::Cache::MemoryStore.new
    Rails.instance_variable_set(:@cache, @memory_cache)
  end

  teardown do
    Rails.instance_variable_set(:@cache, @original_cache)
  end

  test "stores concepts in Rails.cache on success" do
    concepts = ["Concept A", "Concept B", "Concept C"]
    ImageConceptService.any_instance.stubs(:generate).returns(concepts)

    GenerateConceptsJob.perform_now(@post.id, @cache_key)

    cached = @memory_cache.read(@cache_key)
    assert_equal "ready", cached[:status]
    assert_equal concepts, cached[:concepts]
  end

  test "stores error in cache when service raises" do
    ImageConceptService.any_instance.stubs(:generate).raises(
      ImageConceptService::ConceptGenerationError.new("Something went wrong")
    )

    GenerateConceptsJob.perform_now(@post.id, @cache_key)

    cached = @memory_cache.read(@cache_key)
    assert_equal "error", cached[:status]
    assert_match(/Something went wrong/, cached[:error])
  end

  test "stores error in cache when post not found" do
    GenerateConceptsJob.perform_now(999_999_999, @cache_key)

    cached = @memory_cache.read(@cache_key)
    assert_equal "error", cached[:status]
    assert_match(/not found/i, cached[:error])
  end
end
