require "test_helper"

class Newsrooms::Posts::PermaslugsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Permaslug Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current)
  end

  test "create adds a new permaslug" do
    assert_difference "@post.permaslugs.count", 1 do
      post newsrooms_post_permaslugs_path(@newsroom, @post), params: { slug: "fresh-slug" }
    end
    assert_response :redirect
  end

  test "create rejects blank slug" do
    assert_no_difference "Permaslug.count" do
      post newsrooms_post_permaslugs_path(@newsroom, @post), params: { slug: "" }
    end
    follow_redirect!
    assert_match(/blank/i, flash[:alert] || response.body)
  end

  test "create rejects duplicate slug" do
    @post.permaslugs.create!(slug: "taken-slug", primary: false)
    assert_no_difference "Permaslug.count" do
      post newsrooms_post_permaslugs_path(@newsroom, @post), params: { slug: "taken-slug" }
    end
  end

  test "destroy removes a non-primary permaslug" do
    permaslug = @post.permaslugs.create!(slug: "to-delete", primary: false)
    assert_difference "Permaslug.count", -1 do
      delete newsrooms_post_permaslug_path(@newsroom, @post, permaslug)
    end
  end

  test "destroy refuses to delete primary slug" do
    primary = @post.permaslugs.find(&:primary?) || @post.permaslugs.create!(slug: "primary-slug", primary: true)
    assert_no_difference "Permaslug.count" do
      delete newsrooms_post_permaslug_path(@newsroom, @post, primary)
    end
  end

  test "promote sets a slug as primary" do
    new_slug = @post.permaslugs.create!(slug: "promoted-slug", primary: false)
    patch promote_newsrooms_post_permaslug_path(@newsroom, @post, new_slug)
    assert_response :redirect
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_permaslugs_path(@newsroom, @post), params: { slug: "x" }
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
