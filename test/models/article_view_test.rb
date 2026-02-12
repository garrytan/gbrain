require "test_helper"

class ArticleViewTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @post = posts(:published_post)
  end

  test "creates valid article view" do
    view = ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: Time.current)
    assert view.persisted?
    assert_equal 60, view.duration_seconds
  end

  test "requires visited_at" do
    view = ArticleView.new(user: @user, post: @post, duration_seconds: 60)
    assert_not view.valid?
    assert_includes view.errors[:visited_at], "can't be blank"
  end

  test "clamps duration to 0-1800" do
    view = ArticleView.new(user: @user, post: @post, duration_seconds: -1, visited_at: Time.current)
    assert_not view.valid?

    view.duration_seconds = 1801
    assert_not view.valid?

    view.duration_seconds = 1800
    assert view.valid?
  end

  test "engaged scope filters views with 30+ seconds" do
    ArticleView.create!(user: @user, post: @post, duration_seconds: 10, visited_at: Time.current)
    ArticleView.create!(user: @user, post: @post, duration_seconds: 45, visited_at: Time.current)
    ArticleView.create!(user: @user, post: @post, duration_seconds: 120, visited_at: Time.current)

    assert_equal 2, ArticleView.engaged.count
  end

  test "recent scope filters by days" do
    ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: 3.days.ago)
    ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: 10.days.ago)

    assert_equal 2, ArticleView.recent(30).count
    assert_equal 1, ArticleView.recent(7).count
  end

  test "for_user and for_post scopes" do
    other_user = users(:verified_user)
    other_post = posts(:members_only_post)

    ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: Time.current)
    ArticleView.create!(user: other_user, post: other_post, duration_seconds: 60, visited_at: Time.current)

    assert_equal 1, ArticleView.for_user(@user).count
    assert_equal 1, ArticleView.for_post(@post).count
  end

  test "user has_many article_views" do
    ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: Time.current)
    assert_equal 1, @user.article_views.count
  end

  test "post has_many article_views" do
    ArticleView.create!(user: @user, post: @post, duration_seconds: 60, visited_at: Time.current)
    assert_equal 1, @post.article_views.count
  end
end
