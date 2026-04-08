# frozen_string_literal: true

# Helpers for testing authorization in admin controllers.
#
#   sign_in_as @author
#   switch_to_newsroom @gl
#   assert_denied { delete admin_post_path(@post) }
#
module AuthorizationTestHelper
  # Assert that a request is denied (redirected with flash alert).
  def assert_denied(&block)
    block.call
    assert_response :redirect, "Expected redirect for denied access, got #{response.status}"
    assert_equal "You are not authorized to access this page.", flash[:alert]
  end

  # Assert all actions on a controller are covered by permit declarations.
  def assert_all_actions_permitted(controller_class)
    ungated = controller_class.action_methods.select do |action|
      controller_class.permit_declarations.none? do |d|
        (d[:only].nil? && d[:except].nil?) ||
        d[:only]&.include?(action.to_sym)
      end
    end
    assert_empty ungated,
      "#{controller_class}: actions without permit declarations: #{ungated.join(', ')}"
  end

  # Switch admin newsroom context.
  # No-op: Current.newsroom is derived from hostname (or URL slug on
  # /newsrooms/:slug routes). Tests default to garryslist.org, which already
  # resolves to the GL newsroom. Kept as a shim so existing tests compile.
  def switch_to_newsroom(newsroom)
    # intentionally empty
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
