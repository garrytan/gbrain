# frozen_string_literal: true

# Helpers for testing Gatekeeper authorization.
#
# Unit tests:
#
#   assert_role @editor, :editor
#   assert policy_for(@editor).editor.authorized?
#
# Integration tests (requires SessionTestHelper):
#
#   sign_in_as @author
#   switch_to_newsroom @gl
#   assert_denied { post admin_posts_path, params: { post: { title: "x" } } }
#
module GatekeeperTestHelper
  # Build a NewsroomPolicy for a user + newsroom pair.
  def policy_for(user, newsroom: newsrooms(:garrys_list))
    NewsroomPolicy.new(user: user, newsroom: newsroom)
  end

  # Assert a user has a specific role in a newsroom.
  def assert_role(user, expected_role, newsroom: newsrooms(:garrys_list))
    assert_equal expected_role, policy_for(user, newsroom: newsroom).role,
      "Expected #{user&.email_address || 'nil'} to have role #{expected_role}"
  end

  # Assert that a request is denied (redirected with flash alert).
  def assert_denied(&block)
    block.call
    assert_response :redirect, "Expected redirect for denied access, got #{response.status}"
    assert_equal "You are not authorized to access this page.", flash[:alert]
  end

  # Assert all actions on a controller are covered by authorize declarations.
  def assert_all_actions_gated(controller_class)
    ungated = controller_class.action_methods.select do |action|
      controller_class._gatekeeper_declarations.none? do |d|
        (d[:only].nil? && d[:except].nil?) ||
        d[:only]&.include?(action.to_sym)
      end
    end
    assert_empty ungated,
      "#{controller_class}: ungated actions: #{ungated.join(', ')}"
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
