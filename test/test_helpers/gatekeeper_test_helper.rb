# frozen_string_literal: true

# Helpers for testing Gatekeeper policies.
#
# Unit tests:
#
#   assert_authorized @editor, Post, :manage
#   refute_authorized @author, Post, :admin
#
# Integration tests (requires SessionTestHelper):
#
#   sign_in_as @contributor
#   switch_to_newsroom @gl
#   assert_denied { post admin_posts_path, params: { post: { title: "x" } } }
#
module GatekeeperTestHelper
  # Build a policy for a user + newsroom pair.
  def policy_as(user, model_or_record, newsroom: newsrooms(:garrys_list))
    Gatekeeper.policy_for(model_or_record).new(user: user, newsroom: newsroom)
  end

  # Assert a user is authorized at a given level.
  def assert_authorized(user, model, level, newsroom: newsrooms(:garrys_list))
    policy = policy_as(user, model, newsroom: newsroom)
    assert policy.send(level).authorized?,
      "Expected #{user&.email_address || 'nil'} to be authorized for #{level} on #{model}"
  end

  # Assert a user is NOT authorized at a given level.
  def refute_authorized(user, model, level, newsroom: newsrooms(:garrys_list))
    policy = policy_as(user, model, newsroom: newsroom)
    refute policy.send(level).authorized?,
      "Expected #{user&.email_address || 'nil'} NOT to be authorized for #{level} on #{model}"
  end

  # Assert that a request is denied (redirected with flash alert).
  def assert_denied(&block)
    block.call
    assert_response :redirect, "Expected redirect for denied access, got #{response.status}"
    assert_equal "You are not authorized to access this page.", flash[:alert]
  end

  # Switch admin newsroom context.
  def switch_to_newsroom(newsroom)
    post admin_set_newsroom_path, params: { newsroom_id: newsroom.id }
  end

  # Create a user with a newsroom membership at the given role.
  def create_member(newsroom, role:)
    user = User.create!(
      email_address: "#{role}-#{SecureRandom.hex(4)}@example.com",
      password: "password",
      password_confirmation: "password",
      name: "Test #{role.to_s.capitalize}",
      admin: false,
      accepted_tos_at: Time.current
    )
    NewsroomMembership.create!(user: user, newsroom: newsroom, role: role)
    user
  end
end
