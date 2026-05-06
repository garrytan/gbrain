# frozen_string_literal: true

require "test_helper"

class NewsroomXAccountTest < ActiveSupport::TestCase
  setup do
    @gl = newsrooms(:garrys_list)
    @ra = newsrooms(:root_access)
    @xa = XAccount.create!(username: "fresh_#{SecureRandom.hex(4)}", active: true)
  end

  test "uniqueness on newsroom + x_account" do
    NewsroomXAccount.create!(newsroom: @gl, x_account: @xa)
    dup = NewsroomXAccount.new(newsroom: @gl, x_account: @xa)
    assert_not dup.valid?
  end

  test "same x_account can be tracked by multiple newsrooms" do
    NewsroomXAccount.create!(newsroom: @gl, x_account: @xa)
    NewsroomXAccount.create!(newsroom: @ra, x_account: @xa)
    assert_equal 2, @xa.newsrooms.count
  end

  test "active scope" do
    a = NewsroomXAccount.create!(newsroom: @gl, x_account: @xa, active: true)
    b = NewsroomXAccount.create!(newsroom: @ra, x_account: @xa, active: false)
    assert_includes NewsroomXAccount.active, a
    assert_not_includes NewsroomXAccount.active, b
  end

  # -- posts_count counter cache --

  test "posts_count starts at zero on new join" do
    join = NewsroomXAccount.create!(newsroom: @gl, x_account: @xa)
    assert_equal 0, join.reload.posts_count
  end

  test "recalculate_posts_count! reflects current post chain" do
    join = NewsroomXAccount.create!(newsroom: @gl, x_account: @xa)
    create_post_for(@gl, @xa)
    join.recalculate_posts_count!
    assert_equal 1, join.reload.posts_count
  end

  test "creating a post that links to the tracked X account bumps posts_count" do
    join = NewsroomXAccount.create!(newsroom: @gl, x_account: @xa)
    assert_difference -> { join.reload.posts_count }, 1 do
      create_post_for(@gl, @xa)
    end
  end

  test "destroying a post linked to the tracked X account decrements posts_count" do
    join = NewsroomXAccount.create!(newsroom: @gl, x_account: @xa)
    post = create_post_for(@gl, @xa)
    join.reload
    assert_equal 1, join.posts_count
    post.destroy!
    assert_equal 0, join.reload.posts_count
  end

  test "post pointed at a different X account does not bump this join's posts_count" do
    other_xa = XAccount.create!(username: "other_#{SecureRandom.hex(4)}", active: true)
    join = NewsroomXAccount.create!(newsroom: @gl, x_account: @xa)
    NewsroomXAccount.create!(newsroom: @gl, x_account: other_xa)
    assert_no_difference -> { join.reload.posts_count } do
      create_post_for(@gl, other_xa)
    end
  end

  test "reassigning a post's content_bundle moves the count between joins" do
    other_xa = XAccount.create!(username: "reasgn_#{SecureRandom.hex(4)}", active: true)
    join_a = NewsroomXAccount.create!(newsroom: @gl, x_account: @xa)
    join_b = NewsroomXAccount.create!(newsroom: @gl, x_account: other_xa)

    post = create_post_for(@gl, @xa)
    assert_equal 1, join_a.reload.posts_count
    assert_equal 0, join_b.reload.posts_count

    post.update!(content_bundle: build_x_bundle_for(other_xa))
    assert_equal 0, join_a.reload.posts_count
    assert_equal 1, join_b.reload.posts_count
  end

  private

  def create_post_for(newsroom, x_account)
    Post.create!(
      title: "Counter cache test #{SecureRandom.hex(4)}",
      newsroom: newsroom,
      author: users(:garry_tan),
      status: "published",
      visibility: "public",
      published_at: 1.hour.ago,
      content_bundle: build_x_bundle_for(x_account)
    )
  end

  def build_x_bundle_for(x_account)
    tweet_id = "nxa_test_#{SecureRandom.hex(6)}"
    source = ContentSource.create!(
      source_url: "https://x.com/#{x_account.username}/status/#{tweet_id}",
      source_type: :tweet,
      raw_content: "tweet content",
      metadata: { "tweet_id" => tweet_id }
    )
    XPost.create!(
      tweet_id: tweet_id,
      x_account: x_account,
      content_source: source,
      author_username: x_account.username,
      text: "tweet content",
      tweeted_at: 1.day.ago
    )
    ContentBundle.create!(root_content_source: source, bundle_type: :single)
  end
end
