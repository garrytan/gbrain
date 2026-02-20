require "test_helper"

class PositionableTest < ActiveSupport::TestCase
  setup do
    @author = users(:admin_user)
  end

  # ─────────────────────────────────────────────────────────
  # Post Positionable Tests
  # ─────────────────────────────────────────────────────────

  test "Post#pin_to_position! creates PagePosition" do
    post = Post.create!(title: "T", author: @author, status: "published", visibility: "public")
    post.pin_to_position!(2)

    assert post.pinned?
    assert_equal 2, post.pinned_position
    assert_equal "Headline 1", post.pinned_position_name
    assert_not_nil post.pinned_at
  end

  test "Post#pin_to_position! displaces previous occupant" do
    post1 = Post.create!(title: "P1", author: @author, status: "published", visibility: "public")
    post2 = Post.create!(title: "P2", author: @author, status: "published", visibility: "public")

    post1.pin_to_position!(3)
    post2.pin_to_position!(3)

    assert_not post1.pinned?
    assert post2.pinned?
    assert_equal 3, post2.pinned_position
  end

  test "Post#unpin! removes all page positions" do
    post = Post.create!(title: "T", author: @author, status: "published", visibility: "public")
    post.pin_to_position!(1)
    assert post.pinned?

    post.unpin!
    assert_not post.pinned?
    assert_nil post.pinned_position
  end

  test "Post#pin! defaults to position 1" do
    post = Post.create!(title: "T", author: @author, status: "published", visibility: "public")
    post.pin!

    assert_equal 1, post.pinned_position
    assert_equal "Hero", post.pinned_position_name
  end

  test "Post.at_position returns only posts" do
    post = Post.create!(title: "T", author: @author, status: "published", visibility: "public")
    story = Story.create!(title: "S", status: "published")

    post.pin_to_position!(2)
    story.pin_to_position!(3)

    assert_equal post, Post.at_position(2)
    assert_nil Post.at_position(3) # Story, not Post
  end

  # ─────────────────────────────────────────────────────────
  # Story Positionable Tests
  # ─────────────────────────────────────────────────────────

  test "Story#pin_to_position! creates PagePosition" do
    story = Story.create!(title: "Test Story", status: "published")
    story.pin_to_position!(4)

    assert story.pinned?
    assert_equal 4, story.pinned_position
    assert_equal "Card Left", story.pinned_position_name
    assert_not_nil story.pinned_at
  end

  test "Story#pin_to_position! displaces any type" do
    post = Post.create!(title: "P1", author: @author, status: "published", visibility: "public")
    story = Story.create!(title: "S1", status: "published")

    post.pin_to_position!(1)
    story.pin_to_position!(1)  # Should displace post

    assert_not post.pinned?
    assert story.pinned?
    assert_equal 1, story.pinned_position
  end

  test "Story#unpin! removes page positions" do
    story = Story.create!(title: "S1", status: "published")
    story.pin_to_position!(5)
    assert story.pinned?

    story.unpin!
    assert_not story.pinned?
  end

  test "Story.at_position returns only stories" do
    post = Post.create!(title: "T", author: @author, status: "published", visibility: "public")
    story = Story.create!(title: "S", status: "published")

    post.pin_to_position!(2)
    story.pin_to_position!(3)

    assert_equal story, Story.at_position(3)
    assert_nil Story.at_position(2) # Post, not Story
  end

  test "Story page_positions destroyed with story" do
    story = Story.create!(title: "S1", status: "published")
    story.pin_to_position!(2)
    assert_equal 1, PagePosition.where(positionable: story).count

    story.destroy!
    assert_equal 0, PagePosition.where(positionable_type: "Story", positionable_id: story.id).count
  end

  # ─────────────────────────────────────────────────────────
  # Cross-type position tests
  # ─────────────────────────────────────────────────────────

  test "Posts and Stories can coexist in different positions" do
    post = Post.create!(title: "P1", author: @author, status: "published", visibility: "public")
    story = Story.create!(title: "S1", status: "published")

    post.pin_to_position!(1)
    story.pin_to_position!(4)

    occupied = PagePosition.occupied_positions(page: "homepage")
    assert_equal post, occupied[1]
    assert_equal story, occupied[4]
    assert_nil occupied[2]
  end

  test "pin_to_position! rejects invalid positions" do
    post = Post.create!(title: "T", author: @author, status: "published", visibility: "public")
    story = Story.create!(title: "S", status: "published")

    assert_raises(ArgumentError) { post.pin_to_position!(0) }
    assert_raises(ArgumentError) { post.pin_to_position!(6) }
    assert_raises(ArgumentError) { story.pin_to_position!(-1) }
    assert_raises(ArgumentError) { story.pin_to_position!(99) }
  end
end
