require "test_helper"

class AutoClassifyPostJobTest < ActiveSupport::TestCase
  setup do
    @post = posts(:draft_post)
    @post.post_classifications.destroy_all
  end

  test "classifies a post with channels returned by LLM" do
    housing = channels(:housing)

    AnthropicAdapter.any_instance.stubs(:chat).returns(
      text: "[\"#{housing.name}\"]"
    )

    AutoClassifyPostJob.perform_now(@post.id)

    @post.reload
    assert_equal 1, @post.post_classifications.count
    pc = @post.post_classifications.first
    assert_equal housing, pc.channel
    assert_equal 0.8, pc.confidence
    assert pc.inherited
  end

  test "classifies with multiple channels" do
    housing = channels(:housing)
    sf_bay_area = channels(:sf_bay_area)

    AnthropicAdapter.any_instance.stubs(:chat).returns(
      text: "[\"#{housing.name}\", \"#{sf_bay_area.name}\"]"
    )

    AutoClassifyPostJob.perform_now(@post.id)

    @post.reload
    assert_equal 2, @post.post_classifications.count
    assert_includes @post.channels, housing
    assert_includes @post.channels, sf_bay_area
  end

  test "skips if post already has channels" do
    @post.post_classifications.create!(channel: channels(:housing), confidence: 1.0)

    AnthropicAdapter.any_instance.expects(:chat).never

    AutoClassifyPostJob.perform_now(@post.id)
  end

  test "handles LLM returning invalid channel names gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(
      text: "[\"nonexistent_channel\", \"also_fake\"]"
    )

    AutoClassifyPostJob.perform_now(@post.id)

    @post.reload
    assert_equal 0, @post.post_classifications.count
  end

  test "handles LLM returning non-JSON gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(
      text: "I think this post is about housing policy."
    )

    assert_nothing_raised do
      AutoClassifyPostJob.perform_now(@post.id)
    end

    @post.reload
    assert_equal 0, @post.post_classifications.count
  end

  test "handles LLM errors gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API timeout")

    assert_nothing_raised do
      AutoClassifyPostJob.perform_now(@post.id)
    end

    @post.reload
    assert_equal 0, @post.post_classifications.count
  end

  test "skips if post not found" do
    assert_nothing_raised do
      AutoClassifyPostJob.perform_now(-1)
    end
  end

  test "limits to 3 channels max" do
    channels_list = Channel.real.active.pluck(:name).first(5)
    AnthropicAdapter.any_instance.stubs(:chat).returns(
      text: channels_list.to_json
    )

    AutoClassifyPostJob.perform_now(@post.id)

    @post.reload
    assert @post.post_classifications.count <= 3
  end
end
