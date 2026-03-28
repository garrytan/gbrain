# frozen_string_literal: true

require "test_helper"

class Desk::InvitationsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @newsroom = newsrooms(:garrys_list)
    @admin = users(:garry_tan)
    @invitation = newsroom_invitations(:pending_author)
    sign_in_as @admin
  end

  test "index lists invitations" do
    get newsroom_invitations_path(@newsroom)
    assert_response :success
  end

  test "new renders the invitation form" do
    get new_newsroom_invitation_path(@newsroom)
    assert_response :success
    assert_select "form"
  end

  test "create generates an invitation" do
    assert_difference -> { @newsroom.newsroom_invitations.count }, 1 do
      post newsroom_invitations_path(@newsroom), params: {
        newsroom_invitation: { role: "editor", email: "newinvite@example.com" }
      }
    end
    assert_redirected_to newsroom_invitation_path(@newsroom, NewsroomInvitation.last)
  end

  test "show displays the invitation link" do
    get newsroom_invitation_path(@newsroom, @invitation)
    assert_response :success
    assert_select "input[value*='#{@invitation.token}']"
  end

  test "destroy revokes the invitation" do
    assert_difference -> { @newsroom.newsroom_invitations.count }, -1 do
      delete newsroom_invitation_path(@newsroom, @invitation)
    end
    assert_redirected_to newsroom_invitations_path(@newsroom)
  end

  test "requires admin role" do
    author = users(:applicant_user)
    @newsroom.newsroom_memberships.create!(user: author, role: "author")
    sign_in_as author

    get newsroom_invitations_path(@newsroom)
    assert_response :redirect
  end
end
