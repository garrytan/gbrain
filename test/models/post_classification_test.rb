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

    other_post = posts(:secondary_post)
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
    PostClassification.create!(post: posts(:secondary_post), channel: @public_safety, inherited: false)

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

  # ============================================
  # Admin channel_ids= setter (inherited: false)
  # ============================================

  test "admin channel_ids= creates classifications with inherited false" do
    @post.channel_ids = [@housing.id, @public_safety.id]

    pcs = @post.post_classifications.reload
    assert_equal 2, pcs.length
    pcs.each do |pc|
      assert_not pc.inherited, "Admin-picked channel should have inherited: false"
      assert_equal 1.0, pc.confidence
    end
  end

  test "admin channel_ids= removes deselected channels" do
    @post.post_classifications.create!(channel: @housing, inherited: true, confidence: 0.9)
    @post.post_classifications.create!(channel: @public_safety, inherited: false, confidence: 1.0)

    # Only keep public_safety
    @post.channel_ids = [@public_safety.id]

    pcs = @post.post_classifications.reload
    assert_equal 1, pcs.length
    assert_equal @public_safety.id, pcs.first.channel_id
  end

  test "admin channel_ids= preserves existing classifications for kept channels" do
    existing = @post.post_classifications.create!(channel: @housing, inherited: true, confidence: 0.7)

    # Re-assign same channels — existing record should survive
    @post.channel_ids = [@housing.id]

    pcs = @post.post_classifications.reload
    assert_equal 1, pcs.length
    assert_equal existing.id, pcs.first.id
  end

  test "admin channel_ids= handles blank strings from form params" do
    # Rails multi-select sends ["", "1", "2"] — blanks must be ignored
    @post.channel_ids = ["", @housing.id.to_s]

    pcs = @post.post_classifications.reload
    assert_equal 1, pcs.length
    assert_equal @housing.id, pcs.first.channel_id
  end
end
