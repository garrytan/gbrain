require "test_helper"

class ImageConceptServiceTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    # Ensure post has ActionText content
    @post.content = ActionText::Content.new("San Francisco needs more housing. The YIMBY movement is gaining ground with new policies.")
    @post.save!
  end

  def stub_chat_response(concepts)
    json_body = { "concepts" => concepts }.to_json
    OpenAI::Client.any_instance.stubs(:chat).returns({
      "choices" => [{ "message" => { "content" => json_body } }]
    })
  end

  test "happy path returns 3 concepts from JSON response" do
    concepts = [
      "A forest of skyscrapers growing from soil like trees",
      "Keys melting into the sidewalk of a city street",
      "A bridge made of open doors spanning a bay"
    ]
    stub_chat_response(concepts)

    result = ImageConceptService.new(@post).generate
    assert_equal 3, result.size
    assert_equal concepts, result
  end

  test "returns 2 concepts when only 2 provided" do
    stub_chat_response(["Concept one", "Concept two"])

    result = ImageConceptService.new(@post).generate
    assert_equal 2, result.size
  end

  test "raises ConceptGenerationError when only 1 concept returned" do
    stub_chat_response(["Only one concept"])

    error = assert_raises(ImageConceptService::ConceptGenerationError) do
      ImageConceptService.new(@post).generate
    end
    assert_match(/at least 2 concepts/, error.message)
  end

  test "works with very short post content" do
    @post.content = ActionText::Content.new("Short.")
    @post.save!
    stub_chat_response(["A", "B", "C"])

    result = ImageConceptService.new(@post).generate
    assert_equal 3, result.size
  end

  test "raises on invalid JSON from gpt-4o" do
    OpenAI::Client.any_instance.stubs(:chat).returns({
      "choices" => [{ "message" => { "content" => "not valid json{{{" } }]
    })

    error = assert_raises(ImageConceptService::ConceptGenerationError) do
      ImageConceptService.new(@post).generate
    end
    assert_match(/Invalid JSON/, error.message)
  end

  test "retries on rate limit then succeeds" do
    concepts_json = { "concepts" => ["A", "B", "C"] }.to_json
    call_count = 0

    OpenAI::Client.any_instance.stubs(:chat).with do |_args|
      call_count += 1
      if call_count == 1
        raise Faraday::TooManyRequestsError.new(nil, { status: 429 })
      end
      true
    end.returns({
      "choices" => [{ "message" => { "content" => concepts_json } }]
    })

    # Stub sleep to avoid test slowness
    ImageConceptService.any_instance.stubs(:sleep)

    result = ImageConceptService.new(@post).generate
    assert_equal 3, result.size
    assert_equal 2, call_count
  end

  test "raises after exhausting retries on rate limit" do
    OpenAI::Client.any_instance.stubs(:chat).raises(
      Faraday::TooManyRequestsError.new(nil, { status: 429 })
    )
    ImageConceptService.any_instance.stubs(:sleep)

    assert_raises(Faraday::TooManyRequestsError) do
      ImageConceptService.new(@post).generate
    end
  end

  test "raises ConceptGenerationError on empty post content" do
    @post.content = ActionText::Content.new("")
    @post.save!

    error = assert_raises(ImageConceptService::ConceptGenerationError) do
      ImageConceptService.new(@post).generate
    end
    assert_match(/no content/, error.message)
  end
end
