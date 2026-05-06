require "test_helper"

class ApplicationsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user_with_password = users(:regular_user)
    @passwordless_user = users(:passwordless_user)
  end

  # ─── GET /apply ─────────────────────────────────────────────

  test "new renders apply form for unauthenticated user" do
    get apply_path
    assert_response :success
    assert_select "h2", /Apply to Garry's List/
  end

  test "new redirects to membership if already authenticated" do
    sign_in_as(@user_with_password)
    get apply_path
    assert_redirected_to membership_path
  end

  # ─── POST /apply ────────────────────────────────────────────

  test "create with valid params creates user and sends magic link" do
    assert_difference "User.count", 1 do
      assert_enqueued_emails 1 do
        post apply_path, params: { name: "New Applicant", email_address: "newapplicant@example.com", accept_tos: "1" }
      end
    end

    assert_redirected_to magic_link_sent_path

    user = User.find_by(email_address: "newapplicant@example.com")
    assert_not_nil user
    assert_equal "New Applicant", user.name
    assert_not_nil user.accepted_tos_at
    assert_nil user.password_digest

    # Draft membership created
    assert_not_nil user.membership
    assert user.membership.draft?
  end

  test "create for existing user sends magic link without creating new user" do
    assert_no_difference "User.count" do
      assert_enqueued_emails 1 do
        post apply_path, params: { name: "Whatever", email_address: @user_with_password.email_address, accept_tos: "1" }
      end
    end

    assert_redirected_to magic_link_sent_path
  end

  test "create requires name" do
    assert_no_difference "User.count" do
      post apply_path, params: { name: "", email_address: "test@example.com", accept_tos: "1" }
    end
    assert_response :unprocessable_entity
  end

  test "create requires email" do
    assert_no_difference "User.count" do
      post apply_path, params: { name: "Test User", email_address: "", accept_tos: "1" }
    end
    assert_response :unprocessable_entity
  end

  test "create requires TOS acceptance" do
    assert_no_difference "User.count" do
      post apply_path, params: { name: "Test User", email_address: "test@example.com" }
    end
    assert_response :unprocessable_entity
  end

  test "create is case insensitive for email" do
    assert_no_difference "User.count" do
      assert_enqueued_emails 1 do
        post apply_path, params: { name: "Whatever", email_address: @user_with_password.email_address.upcase, accept_tos: "1" }
      end
    end
    assert_redirected_to magic_link_sent_path
  end

  test "apply then magic link redirects to membership" do
    post apply_path, params: { name: "New User", email_address: "magicflow@example.com", accept_tos: "1" }
    assert_redirected_to magic_link_sent_path

    user = User.find_by(email_address: "magicflow@example.com")
    token = user.generate_token_for(:magic_link)

    # redirect_to is embedded in the magic link URL, not stored in session
    get magic_link_token_path(token: token, redirect_to: "/membership")
    assert_redirected_to membership_url
  end

  test "existing user apply then magic link redirects to membership" do
    post apply_path, params: { name: "Whatever", email_address: @user_with_password.email_address, accept_tos: "1" }
    assert_redirected_to magic_link_sent_path

    token = @user_with_password.generate_token_for(:magic_link)

    get magic_link_token_path(token: token, redirect_to: "/membership")
    assert_redirected_to membership_url
  end

  test "apply flow magic link email contains redirect_to param" do
    perform_enqueued_jobs do
      post apply_path, params: { name: "Email Test", email_address: "emailtest@example.com", accept_tos: "1" }
    end

    email = ActionMailer::Base.deliveries.last
    body = email.body.encoded
    assert_match(/redirect_to=%2Fmembership/, body,
      "Magic link URL should include redirect_to=/membership")
  end

  test "existing user apply flow magic link email contains redirect_to param" do
    perform_enqueued_jobs do
      post apply_path, params: { name: "Whatever", email_address: @user_with_password.email_address, accept_tos: "1" }
    end

    email = ActionMailer::Base.deliveries.last
    body = email.body.encoded
    assert_match(/redirect_to=%2Fmembership/, body,
      "Magic link URL should include redirect_to=/membership")
  end

  test "create updates name for existing user with blank name" do
    @passwordless_user.update_columns(name: nil)

    post apply_path, params: { name: "Updated Name", email_address: @passwordless_user.email_address, accept_tos: "1" }

    @passwordless_user.reload
    assert_equal "Updated Name", @passwordless_user.name
  end

  # ─── Attribution ───────────────────────────────────────────

  test "create with action_group param stores action_group_id in signup_metadata" do
    post apply_path, params: { name: "Group Fan", email_address: "groupfan@example.com", accept_tos: "1", action_group: "42" }
    assert_redirected_to magic_link_sent_path

    user = User.find_by(email_address: "groupfan@example.com")
    assert_equal "42", user.signup_metadata["action_group_id"]
  end

  test "create without action_group param does not include action_group_id" do
    post apply_path, params: { name: "No Group", email_address: "nogroup@example.com", accept_tos: "1" }
    assert_redirected_to magic_link_sent_path

    user = User.find_by(email_address: "nogroup@example.com")
    assert_nil user.signup_metadata["action_group_id"]
  end

  test "create sets account_creation_channel to apply for new user" do
    post apply_path, params: { name: "Channel Test", email_address: "channel-apply@example.com", accept_tos: "1" }
    assert_redirected_to magic_link_sent_path

    user = User.find_by(email_address: "channel-apply@example.com")
    assert_equal "apply", user.signup_metadata["account_creation_channel"]
  end

  test "create does not modify signup_metadata for existing user" do
    original_metadata = @user_with_password.signup_metadata
    post apply_path, params: { name: "Whatever", email_address: @user_with_password.email_address, accept_tos: "1" }
    assert_equal original_metadata, @user_with_password.reload.signup_metadata
  end

  test "quick_start sets account_creation_channel to email_grabber for new user" do
    post article_join_path, params: { email: "grabber@example.com", source_url: "https://garryslist.org/posts/test" }

    user = User.find_by(email_address: "grabber@example.com")
    assert_equal "email_grabber", user.signup_metadata["account_creation_channel"]
  end

  # ─── Quick Start Race Condition ────────────────────────────

  test "quick_start handles RecordNotUnique race when two requests create same user" do
    email = "race_test_#{SecureRandom.hex(4)}@example.com"

    # First, stub find_by to return nil (simulating the race window)
    # then let save raise RecordNotUnique (another request won the race)
    User.stubs(:find_by_email_or_canonical).with(email).returns(nil).then.returns(User.new(email_address: email))

    # Create the user that the "winning" request would have created
    winner = User.create!(email_address: email)
    winner.create_membership!(status: "draft")

    # Unstub find_by_email_or_canonical so the RecordNotUnique rescue can find the existing user
    User.unstub(:find_by_email_or_canonical)

    # Stub User.new.save to raise RecordNotUnique (simulating the losing request)
    User.any_instance.stubs(:save).raises(ActiveRecord::RecordNotUnique.new("duplicate key"))

    assert_no_difference "User.count" do
      post article_join_path, params: { email: email }
    end

    # Should redirect to magic link sent (handled as existing user)
    assert_redirected_to magic_link_sent_path
  end
end

# Outlet-scoped: the mailing-list popup is off on Root Access. The
# `quick_start` endpoint backing it must refuse POSTs from that host so
# a scraped or hand-crafted form can't drop emails into GL's signup
# pipeline.
class ApplicationsControllerOutletGateTest < ActionDispatch::IntegrationTest
  test "quick_start from Root Access host returns 404 and creates no user" do
    host! Outlets::RootAccess.host
    assert_no_difference "User.count" do
      post article_join_path, params: { email: "ra-leak@example.com" }
    end
    assert_response :not_found
  end

  test "quick_start from Garry's List host still works (regression guard)" do
    host! Outlets::GarrysList.host
    email = "gl-keeps-working-#{SecureRandom.hex(4)}@example.com"
    assert_difference "User.count", 1 do
      post article_join_path, params: { email: email }
    end
  end
end
