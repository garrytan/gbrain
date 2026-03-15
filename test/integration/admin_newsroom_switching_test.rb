# frozen_string_literal: true

require "test_helper"

class AdminNewsroomSwitchingTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @gl = newsrooms(:garrys_list)
    @ra = newsrooms(:root_access)
    sign_in_as @admin
  end

  test "default newsroom is GL" do
    get admin_posts_published_path
    assert_equal @gl, Current.newsroom
  end

  test "switching to RA sets Current.newsroom" do
    post admin_set_newsroom_path, params: { newsroom_id: @ra.id }
    assert_response :redirect

    get admin_posts_published_path
    assert_equal @ra, Current.newsroom
  end

  test "switching back to GL works" do
    post admin_set_newsroom_path, params: { newsroom_id: @ra.id }
    get admin_posts_published_path
    assert_equal @ra, Current.newsroom

    post admin_set_newsroom_path, params: { newsroom_id: @gl.id }
    get admin_posts_published_path
    assert_equal @gl, Current.newsroom
  end

  test "published posts are scoped by newsroom" do
    ra_post = Post.create!(title: "RA Story", author: @admin, newsroom: @ra, status: "published", published_at: Time.current)

    # GL newsroom — shouldn't see RA post
    post admin_set_newsroom_path, params: { newsroom_id: @gl.id }
    get admin_posts_published_path
    assert_response :success
    refute_includes assigns(:posts), ra_post

    # RA newsroom — should see RA post
    post admin_set_newsroom_path, params: { newsroom_id: @ra.id }
    get admin_posts_published_path
    assert_response :success
    assert_includes assigns(:posts), ra_post
  end

  test "new post gets current newsroom" do
    post admin_set_newsroom_path, params: { newsroom_id: @ra.id }

    post admin_posts_path, params: {
      post: { title: "New RA Post", status: "draft" }
    }, as: :json

    new_post = Post.order(created_at: :desc).first
    assert_equal @ra, new_post.newsroom
  end

  test "newsroom persists across requests via session" do
    post admin_set_newsroom_path, params: { newsroom_id: @ra.id }

    3.times do
      get admin_posts_published_path
      assert_equal @ra, Current.newsroom
    end
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
