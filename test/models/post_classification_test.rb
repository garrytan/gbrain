require "test_helper"

class PostClassificationTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @housing = channels(:housing)
    @public_safety = channels(:public_safety)
  end

  # Validations
  test "validates confidence in range" do
    pc = PostClassification.new(
      post: @post,
      channel: @housing,
      confidence: 1.5
    )
    assert_not pc.valid?

    pc.confidence = 0.8
    assert pc.valid?
  end

  test "validates unique post and channel combination" do
    PostClassification.create!(
      post: @post,
      channel: @housing,
      confidence: 0.9
    )

    dup = PostClassification.new(
      post: @post,
      channel: @housing,
      confidence: 0.8
    )
    assert_not dup.valid?
    assert_includes dup.errors[:post_id], "has already been taken"
  end

  test "allows same channel for different posts" do
    PostClassification.create!(
      post: @post,
      channel: @housing,
      confidence: 0.9
    )

    other_post = posts(:members_only_post)
    pc = PostClassification.new(
      post: other_post,
      channel: @housing,
      confidence: 0.8
    )
    assert pc.valid?
  end

  # Scopes
  test "auto_inherited scope returns inherited classifications" do
    PostClassification.create!(post: @post, channel: @housing, inherited: true)
    PostClassification.create!(post: posts(:members_only_post), channel: @public_safety, inherited: false)

    inherited = PostClassification.auto_inherited
    inherited.each do |pc|
      assert pc.inherited
    end
  end

  test "manually_assigned scope returns non-inherited classifications" do
    PostClassification.create!(post: @post, channel: @housing, inherited: false)

    manual = PostClassification.manually_assigned
    manual.each do |pc|
      assert_not pc.inherited
    end
  end

  # Defaults
  test "inherited defaults to true" do
    pc = PostClassification.new(post: @post, channel: @housing)
    assert pc.inherited
  end

  test "confidence defaults to 1.0" do
    pc = PostClassification.create!(post: @post, channel: @housing)
    assert_equal 1.0, pc.confidence
  end
end
