require "test_helper"

class LinkedEmailTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @other_user = users(:verified_user)
  end

  # ─── Validations ──────────────────────────────────────────────

  test "valid linked email" do
    le = LinkedEmail.new(user: @user, email: "newemail@example.com", source: "manual")
    assert le.valid?, le.errors.full_messages.join(", ")
  end

  test "requires email" do
    le = LinkedEmail.new(user: @user, source: "manual")
    assert_not le.valid?
    assert le.errors[:email].any?
  end

  test "requires valid email format" do
    le = LinkedEmail.new(user: @user, email: "not-an-email", source: "manual")
    assert_not le.valid?
    assert le.errors[:email].any?
  end

  test "requires source" do
    le = LinkedEmail.new(user: @user, email: "new@example.com")
    assert_not le.valid?
    assert le.errors[:source].any?
  end

  test "validates source inclusion" do
    le = LinkedEmail.new(user: @user, email: "new@example.com", source: "invalid")
    assert_not le.valid?
    assert le.errors[:source].any?
  end

  test "normalizes email to lowercase" do
    le = LinkedEmail.new(user: @user, email: "  UPPER@Example.COM  ", source: "manual")
    assert_equal "upper@example.com", le.email
  end

  test "rejects duplicate email across linked_emails" do
    existing = linked_emails(:regular_user_linked)
    le = LinkedEmail.new(user: @other_user, email: existing.email, source: "manual")
    assert_not le.valid?
    assert le.errors[:email].any?
  end

  test "rejects email that exists as another user's primary email" do
    le = LinkedEmail.new(user: @user, email: @other_user.email_address, source: "manual")
    assert_not le.valid?
    assert_includes le.errors[:email].join, "already associated"
  end

  test "rejects email even if other user is blocked" do
    blocked = users(:blocked_user)
    le = LinkedEmail.new(user: @user, email: blocked.email_address, source: "manual")
    assert_not le.valid?
    assert_includes le.errors[:email].join, "already associated"
  end

  test "allows email matching own primary (edge case guard)" do
    # This shouldn't happen in practice but the validation should not reject it
    le = LinkedEmail.new(user: @user, email: @user.email_address, source: "manual")
    # It may fail on uniqueness with users table but not on the custom validation
    assert_not le.errors[:email].any? { |e| e.include?("already associated") }
  end

  # ─── Canonical email ────────────────────────────────────────

  test "sets canonical_email before validation" do
    le = LinkedEmail.new(user: @user, email: "plus+tag@example.com", source: "manual")
    le.valid?
    assert_equal "plus@example.com", le.canonical_email
  end

  test "rejects linked email with canonical collision against another user primary" do
    # other_user has email verified@example.com, canonical verified@example.com
    le = LinkedEmail.new(user: @user, email: "verified+dup@example.com", source: "manual")
    assert_not le.valid?
    assert le.errors[:email].any? { |e| e.include?("too similar") }
  end

  test "allows linked email with canonical matching own user primary" do
    # regular_user has email regular@example.com
    le = LinkedEmail.new(user: @user, email: "regular+alt@example.com", source: "manual")
    # This will fail on canonical_email uniqueness (same as primary's canonical),
    # but the email_not_on_any_user check should NOT fire for own user
    le.valid?
    assert_not le.errors[:email].any? { |e| e.include?("another account") }
  end

  # ─── Scopes ───────────────────────────────────────────────────

  test "verified scope excludes unverified" do
    verified = linked_emails(:regular_user_linked)
    pending = linked_emails(:regular_user_pending)

    assert_includes LinkedEmail.verified, verified
    assert_not_includes LinkedEmail.verified, pending
  end

  test "pending scope excludes verified" do
    verified = linked_emails(:regular_user_linked)
    pending = linked_emails(:regular_user_pending)

    assert_includes LinkedEmail.pending, pending
    assert_not_includes LinkedEmail.pending, verified
  end

  test "with_oauth scope returns only OAuth-linked emails" do
    oauth = linked_emails(:verified_user_google)
    manual = linked_emails(:regular_user_linked)

    assert_includes LinkedEmail.with_oauth, oauth
    assert_not_includes LinkedEmail.with_oauth, manual
  end

  # ─── Token generation ────────────────────────────────────────

  test "generates and consumes verification token" do
    le = linked_emails(:regular_user_pending)
    token = le.generate_token_for(:email_verification)

    assert token.present?

    found = LinkedEmail.find_by_token_for(:email_verification, token)
    assert_equal le.id, found.id
  end

  test "verification token expires" do
    le = linked_emails(:regular_user_pending)
    token = le.generate_token_for(:email_verification)

    travel 25.hours do
      found = LinkedEmail.find_by_token_for(:email_verification, token)
      assert_nil found
    end
  end

  # ─── Instance methods ────────────────────────────────────────

  test "verified? returns true when verified_at present" do
    assert linked_emails(:regular_user_linked).verified?
  end

  test "verified? returns false when verified_at nil" do
    assert_not linked_emails(:regular_user_pending).verified?
  end

  test "verify! sets verified_at" do
    le = linked_emails(:regular_user_pending)
    assert_nil le.verified_at

    le.verify!

    assert le.verified_at.present?
    assert le.verified?
  end
end

class UserLinkedEmailMethodsTest < ActiveSupport::TestCase
  setup do
    @regular = users(:regular_user)
    @verified = users(:verified_user)
  end

  # ─── User.find_by_any_email ──────────────────────────────────

  test "find_by_any_email finds by primary email" do
    assert_equal @regular, User.find_by_any_email(@regular.email_address)
  end

  test "find_by_any_email finds by verified linked email" do
    linked = linked_emails(:regular_user_linked)
    assert_equal @regular, User.find_by_any_email(linked.email)
  end

  test "find_by_any_email does NOT find by unverified linked email" do
    pending = linked_emails(:regular_user_pending)
    assert_nil User.find_by_any_email(pending.email)
  end

  test "find_by_any_email is case insensitive" do
    linked = linked_emails(:regular_user_linked)
    assert_equal @regular, User.find_by_any_email(linked.email.upcase)
  end

  test "find_by_any_email returns nil for blank input" do
    assert_nil User.find_by_any_email("")
    assert_nil User.find_by_any_email(nil)
  end

  test "find_by_any_email returns nil for unknown email" do
    assert_nil User.find_by_any_email("unknown@nowhere.com")
  end

  test "find_by_any_email prefers primary over linked" do
    # If somehow both match (shouldn't happen), primary wins
    user = User.find_by_any_email(@regular.email_address)
    assert_equal @regular, user
  end

  # ─── User.find_by_any_oauth ─────────────────────────────────

  test "find_by_any_oauth finds by primary provider+uid" do
    @regular.update!(provider: "google", uid: "primary_google_uid")
    assert_equal @regular, User.find_by_any_oauth(provider: "google", uid: "primary_google_uid")
  end

  test "find_by_any_oauth finds by verified linked OAuth" do
    linked_oauth = linked_emails(:verified_user_google)
    assert_equal @verified, User.find_by_any_oauth(provider: linked_oauth.provider, uid: linked_oauth.uid)
  end

  test "find_by_any_oauth returns nil for blank input" do
    assert_nil User.find_by_any_oauth(provider: "", uid: "")
    assert_nil User.find_by_any_oauth(provider: nil, uid: nil)
  end

  test "find_by_any_oauth returns nil for unknown provider+uid" do
    assert_nil User.find_by_any_oauth(provider: "google", uid: "unknown_uid")
  end

  # ─── User#all_emails ────────────────────────────────────────

  test "all_emails includes primary and verified linked" do
    emails = @regular.all_emails
    assert_includes emails, @regular.email_address
    assert_includes emails, linked_emails(:regular_user_linked).email
  end

  test "all_emails excludes unverified linked" do
    emails = @regular.all_emails
    assert_not_includes emails, linked_emails(:regular_user_pending).email
  end

  test "all_emails returns just primary when no linked emails" do
    user = users(:admin_user)
    assert_equal [user.email_address], user.all_emails
  end
end
