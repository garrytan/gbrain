# frozen_string_literal: true

require "test_helper"

class Newsrooms::Posts::CallToActionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:garry_tan)
    @post = posts(:published_post)
    sign_in_as @admin
  end

  # -- Auth --

  test "unauthenticated user is redirected" do
    sign_out
    get newsrooms_post_call_to_action_path(@newsroom, @post)
    assert_response :redirect
  end

  test "author role is denied" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author

    get newsrooms_post_call_to_action_path(@newsroom, @post)
    assert_response :redirect
  end

  # -- Show --

  test "show renders CTA form" do
    get newsrooms_post_call_to_action_path(@newsroom, @post)
    assert_response :success
  end

  # -- Update --

  test "update saves call to action" do
    patch newsrooms_post_call_to_action_path(@newsroom, @post), params: {
      call_to_action: { type: "email", text: "Email the Board", url: "https://example.com", deadline: "January 30, 2026" }
    }
    assert_redirected_to newsrooms_post_call_to_action_path(@newsroom, @post)

    @post.reload
    assert_equal "email", @post.call_to_action["type"]
    assert_equal "Email the Board", @post.call_to_action["text"]
  end

  # -- Destroy --

  test "destroy removes call to action" do
    @post.update!(structured_content: { "call_to_action" => { "type" => "email", "text" => "Do it" } })

    delete newsrooms_post_call_to_action_path(@newsroom, @post)
    assert_redirected_to newsrooms_post_call_to_action_path(@newsroom, @post)

    @post.reload
    assert_nil @post.call_to_action
  end
end
