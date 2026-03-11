require "test_helper"

class XThreadEditServiceTest < ActiveSupport::TestCase
  setup do
    @x_thread = x_threads(:draft_thread)
    @service = XThreadEditService.new(@x_thread)
  end

  # ─── rewrite_to_fit! ───────────────────────────────────────────

  test "rewrite_to_fit uses Sonnet model" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns({ content: "Short rewritten tweet" })

    AnthropicAdapter.expects(:new).with(model: AnthropicAdapter::MODEL_SONNET).returns(adapter_mock)

    @service.rewrite_to_fit!(position: 0)
  end

  test "rewrite_to_fit calls chat with messages array containing user role" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.expects(:chat).with { |kwargs|
      msgs = kwargs[:messages]
      msgs.is_a?(Array) &&
        msgs.length == 1 &&
        msgs[0][:role] == "user" &&
        msgs[0][:content].include?("Rewrite this tweet") &&
        msgs[0][:content].include?(@x_thread.tweets[0]["text"])
    }.returns({ content: "Rewritten tweet" })

    AnthropicAdapter.expects(:new).with(model: AnthropicAdapter::MODEL_SONNET).returns(adapter_mock)

    @service.rewrite_to_fit!(position: 0)
  end

  test "rewrite_to_fit updates tweet text in DB and returns thread" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "New short text" })

    result = @service.rewrite_to_fit!(position: 0)

    assert_kind_of XThread, result
    assert_equal "New short text", result.tweets[0]["text"]
    # Verify it persisted
    @x_thread.reload
    assert_equal "New short text", @x_thread.tweets[0]["text"]
  end

  test "rewrite_to_fit strips surrounding quotes from response" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: '"Quoted response text"' })

    result = @service.rewrite_to_fit!(position: 0)
    assert_equal "Quoted response text", result.tweets[0]["text"]
  end

  test "rewrite_to_fit raises for nonexistent position" do
    assert_raises(ActiveRecord::RecordNotFound) do
      @service.rewrite_to_fit!(position: 99)
    end
  end

  test "rewrite_to_fit raises for already-posted tweet" do
    thread = x_threads(:posted_thread)
    service = XThreadEditService.new(thread)

    assert_raises(RuntimeError, /already posted/) do
      service.rewrite_to_fit!(position: 0)
    end
  end

  test "rewrite_to_fit preserves other tweets unchanged" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Changed text" })

    original_tweet_1 = @x_thread.tweets[1]["text"]
    original_tweet_2 = @x_thread.tweets[2]["text"]

    @service.rewrite_to_fit!(position: 0)
    @x_thread.reload

    assert_equal original_tweet_1, @x_thread.tweets[1]["text"]
    assert_equal original_tweet_2, @x_thread.tweets[2]["text"]
  end

  # ─── split! ────────────────────────────────────────────────────

  test "split uses Sonnet model" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns({ content: "Part one\n---\nPart two" })

    AnthropicAdapter.expects(:new).with(model: AnthropicAdapter::MODEL_SONNET).returns(adapter_mock)

    @service.split!(position: 0)
  end

  test "split parses --- delimited response into multiple tweets" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "First split tweet\n---\nSecond split tweet\n---\nThird split tweet"
    })

    result = @service.split!(position: 0)

    # Original had 3 tweets. Split tweet 0 into 3 → 5 total
    assert_equal 5, result.tweets.length
    assert_equal "First split tweet", result.tweets[0]["text"]
    assert_equal "Second split tweet", result.tweets[1]["text"]
    assert_equal "Third split tweet", result.tweets[2]["text"]
  end

  test "split renumbers all positions sequentially" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "Part A\n---\nPart B"
    })

    result = @service.split!(position: 0)

    result.tweets.each_with_index do |tweet, i|
      assert_equal i, tweet["position"], "Tweet at index #{i} has wrong position"
    end
  end

  test "split falls back to double-newline parsing when no --- delimiter" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "First part of the thread\n\nSecond part follows up"
    })

    result = @service.split!(position: 0)

    # Should parse into 2 tweets from the double newline
    assert_operator result.tweets.length, :>=, 4  # 2 new + 2 original remaining
    assert_equal "First part of the thread", result.tweets[0]["text"]
    assert_equal "Second part follows up", result.tweets[1]["text"]
  end

  test "split raises for already-posted tweet" do
    thread = x_threads(:posted_thread)
    service = XThreadEditService.new(thread)

    assert_raises(RuntimeError, /already posted/) do
      service.split!(position: 0)
    end
  end

  test "split new tweets have correct JSONB structure" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "Split A\n---\nSplit B"
    })

    result = @service.split!(position: 0)

    new_tweet = result.tweets[0]
    assert_equal [], new_tweet["media_content_media_ids"]
    assert_nil new_tweet["quote_tweet_url"]
    assert_nil new_tweet["card_url"]
    assert_nil new_tweet["x_tweet_id"]
    assert_nil new_tweet["posted_at"]
  end

  # ─── regenerate! ───────────────────────────────────────────────

  test "regenerate uses Opus model" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.stubs(:chat).returns({ content: "Fresh regenerated take" })

    AnthropicAdapter.expects(:new).with(model: AnthropicAdapter::MODEL_OPUS).returns(adapter_mock)

    @service.regenerate!(position: 0)
  end

  test "regenerate calls chat with thread context and article info" do
    AnthropicAdapter.any_instance.unstub(:chat)

    adapter_mock = mock("adapter")
    adapter_mock.expects(:chat).with { |kwargs|
      msgs = kwargs[:messages]
      content = msgs[0][:content]
      content.include?("Regenerate tweet") &&
        content.include?("Full thread:") &&
        content.include?(@x_thread.post.title) &&
        content.include?("garryslist.org/posts/")
    }.returns({ content: "Bold new take" })

    AnthropicAdapter.expects(:new).with(model: AnthropicAdapter::MODEL_OPUS).returns(adapter_mock)

    @service.regenerate!(position: 0)
  end

  test "regenerate updates single tweet and preserves others" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Brand new tweet" })

    original_tweet_1 = @x_thread.tweets[1]["text"]

    result = @service.regenerate!(position: 0)

    assert_equal "Brand new tweet", result.tweets[0]["text"]
    assert_equal original_tweet_1, result.tweets[1]["text"]
  end

  test "regenerate raises for already-posted tweet" do
    thread = x_threads(:posted_thread)
    service = XThreadEditService.new(thread)

    assert_raises(RuntimeError, /already posted/) do
      service.regenerate!(position: 0)
    end
  end

  test "regenerate strips surrounding quotes from response" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "'Single quoted response'" })

    result = @service.regenerate!(position: 0)
    assert_equal "Single quoted response", result.tweets[0]["text"]
  end

  # ─── Private helper edge cases ─────────────────────────────────

  test "thread_context_summary includes POSTED label for posted tweets" do
    thread = x_threads(:failed_thread)
    service = XThreadEditService.new(thread)

    # The first tweet has x_tweet_id set
    summary = service.send(:thread_context_summary)
    assert_includes summary, "[POSTED]"
  end

  test "can operate on middle tweet in thread" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Updated middle" })

    result = @service.rewrite_to_fit!(position: 1)
    assert_equal "Updated middle", result.tweets[1]["text"]
    # Position 0 and 2 unchanged
    assert_equal @x_thread.tweets[0]["text"], result.tweets[0]["text"]
  end

  test "can split middle tweet preserving surrounding tweets" do
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "Split first\n---\nSplit second"
    })

    original_first = @x_thread.tweets[0]["text"]
    original_last = @x_thread.tweets[2]["text"]

    result = @service.split!(position: 1)

    assert_equal 4, result.tweets.length
    assert_equal original_first, result.tweets[0]["text"]
    assert_equal "Split first", result.tweets[1]["text"]
    assert_equal "Split second", result.tweets[2]["text"]
    assert_equal original_last, result.tweets[3]["text"]
  end

  test "failed thread allows editing unposted tweets" do
    thread = x_threads(:failed_thread)
    service = XThreadEditService.new(thread)

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "Fixed tweet" })

    # Position 1 is unposted in the failed_thread fixture
    result = service.rewrite_to_fit!(position: 1)
    assert_equal "Fixed tweet", result.tweets[1]["text"]
  end

  test "failed thread blocks editing posted tweets" do
    thread = x_threads(:failed_thread)
    service = XThreadEditService.new(thread)

    # Position 0 is posted in the failed_thread fixture
    assert_raises(RuntimeError, /already posted/) do
      service.rewrite_to_fit!(position: 0)
    end
  end

  # ─── voice_rules_for_editing ────────────────────────────────

  test "voice_rules_for_editing uses WritingVoice when x_thread has writing_voice_id" do
    voice = writing_voices(:garry_voice)
    voice.update_column(:channel_voices, { "x_thread" => "Punchy founder energy. No corporate speak." })
    @x_thread.update_column(:writing_voice_id, voice.id)
    service = XThreadEditService.new(@x_thread.reload)

    result = service.voice_rules_for_editing
    assert_includes result, "How Garry Actually Sounds"   # from voice_dna
    assert_includes result, "Punchy founder energy"        # from x_thread channel voice
  end

  test "voice_rules_for_editing falls back to VOICE_RULES when no voice source" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    @x_thread.update_column(:writing_voice_id, nil)
    service = XThreadEditService.new(@x_thread.reload)

    result = service.voice_rules_for_editing
    assert_equal XThread::VOICE_RULES, result
  ensure
    ENV.delete("DISABLE_WRITING_VOICES")
  end

  test "rewrite_to_fit uses selected voice rules in prompt" do
    voice = writing_voices(:garry_voice)
    voice.update_column(:channel_voices, { "x_thread" => "Short, spicy, founder takes." })
    @x_thread.update_column(:writing_voice_id, voice.id)
    service = XThreadEditService.new(@x_thread.reload)

    AnthropicAdapter.any_instance.unstub(:chat)
    adapter_mock = mock("adapter")
    adapter_mock.expects(:chat).with { |kwargs|
      content = kwargs[:messages][0][:content]
      content.include?("How Garry Actually Sounds") &&
        content.include?("Short, spicy, founder takes") &&
        !content.include?(XThread::VOICE_RULES)
    }.returns({ content: "Compressed tweet" })

    AnthropicAdapter.expects(:new).with(model: AnthropicAdapter::MODEL_SONNET).returns(adapter_mock)
    service.rewrite_to_fit!(position: 0)
  end
end
