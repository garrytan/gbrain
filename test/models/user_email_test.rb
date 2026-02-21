require "test_helper"

class UserEmailTest < ActiveSupport::TestCase
  test "edited_by association loads the admin user" do
    admin = users(:admin_user)
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Test body",
      edited_by: admin
    )

    email.reload
    assert_equal admin, email.edited_by
  end

  test "edited_by is optional" do
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Test body"
    )

    assert_nil email.edited_by
  end

  # ─── Signoff resolution ──────────────────────────────────────

  test "resolve_signoff replaces placeholder with admin first name" do
    admin = users(:admin_user)
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Great question about housing.\n\n{{signoff}}"
    )

    result = email.resolve_signoff(admin)
    assert_equal "Great question about housing.\n\n-#{admin.first_name}", result
  end

  test "resolve_signoff falls back to Garry when no admin" do
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Hello!\n\n{{signoff}}"
    )

    result = email.resolve_signoff
    assert_equal "Hello!\n\n-Garry", result
  end

  test "resolve_signoff is a no-op when no placeholder in body" do
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Hello!\n\n-Shaudi"
    )

    result = email.resolve_signoff(users(:admin_user))
    assert_equal "Hello!\n\n-Shaudi", result
  end

  test "resolve_signoff! persists to final_body" do
    admin = users(:admin_user)
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Great question.\n\n{{signoff}}"
    )

    email.resolve_signoff!(admin)
    email.reload

    assert_equal "Great question.\n\n-#{admin.first_name}", email.final_body
  end

  test "resolve_signoff! preserves generated_body unchanged" do
    admin = users(:admin_user)
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "Great question.\n\n{{signoff}}"
    )

    email.resolve_signoff!(admin)
    email.reload

    assert_equal "Great question.\n\n{{signoff}}", email.generated_body
  end

  test "resolve_signoff_in class method works standalone" do
    result = UserEmail.resolve_signoff_in("Hello {{signoff}}", "Forrest")
    assert_equal "Hello -Forrest", result
  end
end
