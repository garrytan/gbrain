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
      "A forest of skyscrapers growing from soil like trees with roots made of transit lines",
      "Keys melting into the sidewalk of a city street while apartment doors glow overhead",
      "A bridge made of open doors spanning a bay with families walking across"
    ]
    stub_chat_response(concepts)

    result = ImageConceptService.new(@post).generate
    assert_equal 3, result.size
    assert_equal concepts, result
  end

  test "returns 2 concepts when only 2 provided" do
    stub_chat_response([
      "A concept about housing that is long enough to pass validation",
      "Another concept about urban policy with enough detail"
    ])

    result = ImageConceptService.new(@post).generate
    assert_equal 2, result.size
  end

  test "works with very short post content" do
    @post.content = ActionText::Content.new("Short.")
    @post.save!
    stub_chat_response([
      "A detailed concept about the brevity of communication in modern cities",
      "Another detailed visual concept with plenty of specific physical detail",
      "A third concept describing a scene with textures and lighting"
    ])

    result = ImageConceptService.new(@post).generate
    assert_equal 3, result.size
  end

  test "raises on invalid JSON from model" do
    OpenAI::Client.any_instance.stubs(:chat).returns({
      "choices" => [{ "message" => { "content" => "not valid json{{{" } }]
    })

    error = assert_raises(ImageConceptService::ConceptGenerationError) do
      ImageConceptService.new(@post).generate
    end
    assert_match(/Invalid JSON/, error.message)
  end

  test "retries on rate limit then succeeds" do
    concepts = [
      "A detailed concept about housing policy with specific visual elements",
      "Another concept with enough length and physical detail to pass",
      "A third visual scene describing textures lighting and composition"
    ]
    concepts_json = { "concepts" => concepts }.to_json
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

  # ─── Concept validation tests ───

  test "filters out meta-commentary concepts" do
    stub_chat_response([
      "A sprawling California cityscape with cracked foundations revealing gold coins draining into the ocean",
      "concepts are incorrect",
      "I need to reconsider my approach to this task"
    ])

    result = ImageConceptService.new(@post).generate
    assert_equal 1, result.size
    assert_match(/California cityscape/, result.first)
  end

  test "filters concepts that are too short" do
    stub_chat_response([
      "ok",
      "sure",
      "A detailed visual scene of San Francisco housing blocks with cranes idle against a foggy sunset"
    ])

    result = ImageConceptService.new(@post).generate
    assert_equal 1, result.size
    assert_match(/San Francisco housing/, result.first)
  end

  test "returns empty array when all concepts are garbage" do
    stub_chat_response([
      "error in previous response",
      "let me try again",
      "sorry about that"
    ])

    result = ImageConceptService.new(@post).generate
    assert_equal 0, result.size
  end

  test "returns 1 concept when only 1 valid after filtering" do
    stub_chat_response([
      "A packed warehouse party with campaign posters and neon signs reading OUTCOMES NOT THEATER",
      "I cannot generate that concept",
      "no"
    ])

    result = ImageConceptService.new(@post).generate
    assert_equal 1, result.size
    assert_match(/warehouse party/, result.first)
  end

  test "valid concepts pass through unchanged" do
    concepts = [
      "A cracked golden bear statue on the steps of Sacramento's Capitol, coins spilling from its hollow interior",
      "A split-screen city block: left side thriving with open storefronts and families, right side boarded up with FOR LEASE signs and tumbleweeds",
      "An aerial view of San Francisco where each neighborhood is a different color temperature, warm gold for the Mission, cold blue for the Financial District"
    ]
    stub_chat_response(concepts)

    result = ImageConceptService.new(@post).generate
    assert_equal 3, result.size
    assert_equal concepts, result
  end

  # ─── Section text support ───

  test "accepts section_text parameter" do
    concepts = [
      "A detailed concept focused on the specific section about transit policy reforms",
      "Another visual scene depicting the section's key argument about bus lanes",
      "A third concept with enough detail to be a valid image description"
    ]
    stub_chat_response(concepts)

    result = ImageConceptService.new(@post, section_text: "Transit policy needs major reform in the Bay Area").generate
    assert_equal 3, result.size
  end
end
