# frozen_string_literal: true

require "test_helper"

class AdminNewsroomSwitchingTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @gl = newsrooms(:garrys_list)
    @ra = newsrooms(:root_access)
    sign_in_as @admin
  end

  test "default admin page loads successfully" do
    get published_admin_posts_path
    assert_response :success
  end

  test "switching newsroom persists in session" do
    post admin_set_newsroom_path, params: { newsroom_id: @ra.id }
    assert_response :redirect
    assert_equal @ra.id.to_s, session[:admin_newsroom_id].to_s
  end

  test "switching back to GL updates session" do
    post admin_set_newsroom_path, params: { newsroom_id: @ra.id }
    assert_equal @ra.id.to_s, session[:admin_newsroom_id].to_s

    post admin_set_newsroom_path, params: { newsroom_id: @gl.id }
    assert_equal @gl.id.to_s, session[:admin_newsroom_id].to_s
  end

  test "published posts are scoped by newsroom" do
    ra_post = Post.create!(title: "RA Only Story XYZ123", author: @admin, newsroom: @ra, status: "published", published_at: Time.current)

    # GL newsroom — shouldn't see RA post
    post admin_set_newsroom_path, params: { newsroom_id: @gl.id }
    get published_admin_posts_path
    assert_response :success
    assert_no_match(/RA Only Story XYZ123/, response.body)

    # RA newsroom — should see RA post
    post admin_set_newsroom_path, params: { newsroom_id: @ra.id }
    get published_admin_posts_path
    assert_response :success
    assert_match(/RA Only Story XYZ123/, response.body)
  end

  test "new post gets current newsroom" do
    post admin_set_newsroom_path, params: { newsroom_id: @ra.id }

    post admin_posts_path, params: {
      post: { title: "New RA Post", status: "draft" }
    }, as: :json

    new_post = Post.order(created_at: :desc).first
    assert_equal @ra, new_post.newsroom
  end

  test "newsroom session persists across requests" do
    post admin_set_newsroom_path, params: { newsroom_id: @ra.id }

    3.times do
      get published_admin_posts_path
      assert_response :success
      assert_equal @ra.id.to_s, session[:admin_newsroom_id].to_s
    end
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
