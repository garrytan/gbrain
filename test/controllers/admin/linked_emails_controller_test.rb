require "test_helper"

class Admin::LinkedEmailsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @user = users(:regular_user)
    @other_user = users(:verified_user)
    sign_in_as(@admin)
  end

  # ─── Conflict detection: redirect to merge ──────────────────

  test "redirects to merge when email is another user's primary email" do
    post admin_user_linked_emails_path(@user), params: { email: @other_user.email_address }

    assert_redirected_to merge_admin_user_path(@other_user, target_id: @user.id)
    assert_match(/already belongs to/, flash[:notice])
    assert_match(@other_user.display_name, flash[:notice])
  end

  test "redirects to merge when email is another user's verified linked email" do
    linked = @other_user.linked_emails.create!(
      email: "other-linked@example.com",
      source: "manual",
      verified_at: Time.current
    )

    post admin_user_linked_emails_path(@user), params: { email: linked.email }

    assert_redirected_to merge_admin_user_path(@other_user, target_id: @user.id)
    assert_match(/already belongs to/, flash[:notice])
  end

  test "merge direction: conflict user is source, current user is target" do
    post admin_user_linked_emails_path(@user), params: { email: @other_user.email_address }

    # conflict_user (@other_user) is the source (absorbed)
    # @user is the target (survives) via target_id param
    assert_redirected_to merge_admin_user_path(@other_user, target_id: @user.id)
  end

  # ─── Normal save: no conflict ──────────────────────────────

  test "creates linked email when email is genuinely new" do
    assert_difference "LinkedEmail.count", 1 do
      post admin_user_linked_emails_path(@user), params: { email: "brand-new@example.com" }
    end

    assert_redirected_to admin_user_path(@user)
    assert_match(/added/, flash[:notice])
  end

  test "does not redirect when email belongs to current user" do
    # Entering the user's own primary email shouldn't trigger merge
    post admin_user_linked_emails_path(@user), params: { email: @user.email_address }

    # Should NOT redirect to merge — falls through to normal save
    # Model validation will reject it (email already on users table)
    assert_redirected_to admin_user_path(@user)
    refute_match(/merge/, flash[:notice].to_s)
  end

  test "does not redirect when email belongs to a merged user" do
    merged_user = users(:one)
    merged_user.update!(merged_at: Time.current, merged_into: @other_user)

    post admin_user_linked_emails_path(@user), params: { email: merged_user.email_address }

    # Merged users are shell accounts — should not trigger merge redirect
    assert_redirected_to admin_user_path(@user)
  end

  test "does not redirect for unverified linked email on another user" do
    unverified_email = "unverified-#{SecureRandom.hex(4)}@example.com"
    @other_user.linked_emails.create!(
      email: unverified_email,
      source: "manual"
      # no verified_at — pending
    )

    post admin_user_linked_emails_path(@user), params: { email: unverified_email }

    # find_by_any_email only checks verified linked emails
    # Should NOT redirect to merge
    assert_redirected_to admin_user_path(@user)
  end

  # ─── Destroy ────────────────────────────────────────────────

  test "removes linked email" do
    linked = @user.linked_emails.create!(
      email: "removeme@example.com",
      source: "admin_merge",
      verified_at: Time.current
    )

    assert_difference "LinkedEmail.count", -1 do
      delete admin_user_linked_email_path(@user, linked)
    end

    assert_redirected_to admin_user_path(@user)
    assert_match(/removed/, flash[:notice])
  end

  test "returns alert when linked email not found" do
    delete admin_user_linked_email_path(@user, id: 999999)

    assert_redirected_to admin_user_path(@user)
    assert_match(/not found/, flash[:alert])
  end
end
