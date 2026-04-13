# frozen_string_literal: true

require "test_helper"

class Newsrooms::Guest::InvitationsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @pending = newsroom_invitations(:pending_author)
    @accepted = newsroom_invitations(:accepted_invitation)
    @expired = newsroom_invitations(:expired_invitation)
    @user = users(:applicant_user)
  end

  # -- Auth tests --

  test "unauthenticated user is redirected to sign in" do
    get newsrooms_guest_invitation_path(@newsroom, @pending.token)
    assert_response :redirect
    assert_redirected_to new_session_path
  end

  test "unauthenticated user has return_to set in session" do
    get newsrooms_guest_invitation_path(@newsroom, @pending.token)
    assert_equal newsrooms_guest_invitation_path(@newsroom, @pending.token), session[:return_to]
  end

  test "unauthenticated user cannot accept invitation" do
    patch newsrooms_guest_invitation_path(@newsroom, @pending.token)
    assert_response :redirect
    assert_redirected_to new_session_path
  end

  # -- Show tests --

  test "show renders pending invitation" do
    sign_in_as @user
    get newsrooms_guest_invitation_path(@newsroom, @pending.token)
    assert_response :success
  end

  test "show redirects for already accepted invitation" do
    sign_in_as @user
    get newsrooms_guest_invitation_path(@newsroom, @accepted.token)
    assert_redirected_to newsrooms_root_path(@newsroom)
  end

  test "show renders expired template for expired invitation" do
    sign_in_as @user
    get newsrooms_guest_invitation_path(@newsroom, @expired.token)
    assert_response :success
  end

  test "show redirects for invalid token" do
    sign_in_as @user
    get newsrooms_guest_invitation_path(@newsroom, "bogus_token")
    assert_redirected_to root_path
  end

  test "invalid token does not 500 when unauthenticated" do
    get newsrooms_guest_invitation_path(@newsroom, "bogus_token")
    assert_redirected_to root_path
  end

  # -- Update (accept) tests --

  test "accept creates membership and redirects" do
    sign_in_as @user
    assert_difference -> { @newsroom.newsroom_memberships.count }, 1 do
      patch newsrooms_guest_invitation_path(@newsroom, @pending.token)
    end
    assert_redirected_to newsrooms_root_path(@newsroom)
    assert @pending.reload.accepted?
  end

  test "accept does not work for expired invitation" do
    sign_in_as @user
    assert_no_difference -> { @newsroom.newsroom_memberships.count } do
      patch newsrooms_guest_invitation_path(@newsroom, @expired.token)
    end
  end

  test "accept does not work for already accepted invitation" do
    sign_in_as @user
    assert_no_difference -> { @newsroom.newsroom_memberships.count } do
      patch newsrooms_guest_invitation_path(@newsroom, @accepted.token)
    end
  end

  # -- Theme tests --

  test "show renders newsroom theme CSS" do
    sign_in_as @user
    get newsrooms_guest_invitation_path(@newsroom, @pending.token)
    assert_response :success
    assert_select "style", /--admin-sidebar-bg/
  end
end
