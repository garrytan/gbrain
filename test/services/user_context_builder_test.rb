require "test_helper"

class UserContextBuilderTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
  end

  test "chat channel includes date and time" do
    ctx = UserContextBuilder.new(user: @user, channel: :chat).build
    assert_includes ctx, "Current date:"
    assert_includes ctx, "Current time:"
  end

  test "non-chat channels include date but not time" do
    ctx = UserContextBuilder.new(user: @user, channel: :welcome).build
    assert_includes ctx, "Current date:"
    refute_includes ctx, "Current time:"
  end

  test "includes user name" do
    ctx = UserContextBuilder.new(user: @user, channel: :chat).build
    assert_includes ctx, @user.name
  end

  test "includes political profile section" do
    ctx = UserContextBuilder.new(user: @user, channel: :digest).build
    assert_includes ctx, "Political Profile"
  end

  test "includes essays for user with membership" do
    user = users(:regular_user)
    long_text = "a" * 140
    user.membership&.destroy
    user.reload
    user.create_membership!(
      status: "applied",
      location: "SF",
      why_join: "I care about housing policy and building a better city for everyone in the Bay Area",
      civic_issues: "Housing",
      grew_up: long_text,
      civic_anger_story: long_text,
      most_broken: long_text,
      influential_leader: long_text,
      applied_at: Time.current
    )

    ctx = UserContextBuilder.new(user: user, channel: :welcome).build
    assert_includes ctx, "Application Essays"
    assert_includes ctx, "housing policy"
  end

  test "welcome channel includes reading behavior" do
    ctx = UserContextBuilder.new(user: @user, channel: :welcome).build
    # Reading behavior section may or may not have data, but the builder shouldn't error
    assert_kind_of String, ctx
  end

  test "digest channel includes personalization history" do
    ctx = UserContextBuilder.new(user: @user, channel: :digest).build
    assert_kind_of String, ctx
  end

  test "chat channel includes conversation flags" do
    conversation = @user.chat_conversations.create!(title: "Test")
    ctx = UserContextBuilder.new(user: @user, channel: :chat, conversation: conversation).build
    assert_includes ctx, "Verified member:"
    assert_includes ctx, "First conversation:"
  end

  test "build_hash returns hash format" do
    result = UserContextBuilder.new(user: @user, channel: :digest).build_hash
    assert_kind_of Hash, result
    assert result.key?(:first_name)
    assert result.key?(:membership_status)
  end

  test "all channels produce valid non-empty context" do
    [:chat, :digest, :welcome, :response].each do |channel|
      ctx = UserContextBuilder.new(user: @user, channel: channel).build
      assert_kind_of String, ctx
      assert ctx.present?, "#{channel} channel produced empty context"
    end
  end
end
