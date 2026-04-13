# frozen_string_literal: true

require "test_helper"

class Newsrooms::Posts::ChannelsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:garry_tan)
    @post = posts(:published_post)
    @channel = channels(:housing)
    sign_in_as @admin
  end

  # -- Index --

  test "index lists assigned channels and available channels" do
    @post.post_classifications.create!(channel: @channel, inherited: false, confidence: 1.0)
    get newsrooms_post_channels_path(@newsroom, @post)
    assert_response :success
    assert_select "span", text: @channel.display_name
  end

  test "index shows empty state" do
    get newsrooms_post_channels_path(@newsroom, @post)
    assert_response :success
  end

  # -- Auth --

  test "unauthenticated user is redirected" do
    sign_out
    get newsrooms_post_channels_path(@newsroom, @post)
    assert_response :redirect
  end

  test "author role is denied" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author

    post newsrooms_post_channels_path(@newsroom, @post), params: { channel_id: @channel.id }
    assert_response :redirect
  end

  # -- Create --

  test "adds channel to post" do
    assert_difference -> { @post.post_classifications.count }, 1 do
      post newsrooms_post_channels_path(@newsroom, @post), params: { channel_id: @channel.id }
    end

    classification = @post.post_classifications.last
    assert_equal @channel, classification.channel
    assert_equal false, classification.inherited
    assert_equal 1.0, classification.confidence
  end

  test "does not duplicate existing channel" do
    @post.post_classifications.create!(channel: @channel, inherited: false, confidence: 1.0)

    assert_no_difference -> { @post.post_classifications.count } do
      post newsrooms_post_channels_path(@newsroom, @post), params: { channel_id: @channel.id }
    end
  end

  test "cannot add channel from another newsroom" do
    other_newsroom = newsrooms(:root_access)
    other_channel = Channel.create!(name: "ra_only", display_name: "RA Only", channel_type: "issue", newsroom: other_newsroom)

    post newsrooms_post_channels_path(@newsroom, @post), params: { channel_id: other_channel.id }
    assert_response :not_found
  end

  # -- Destroy --

  test "removes channel from post" do
    @post.post_classifications.create!(channel: @channel, inherited: false, confidence: 1.0)

    assert_difference -> { @post.post_classifications.count }, -1 do
      delete newsrooms_post_channel_path(@newsroom, @post, @channel)
    end
  end

  test "destroy with nonexistent classification returns not found" do
    delete newsrooms_post_channel_path(@newsroom, @post, @channel)
    assert_response :not_found
  end
end
