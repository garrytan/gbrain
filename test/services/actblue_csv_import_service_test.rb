require "test_helper"

class ActblueCsvImportServiceTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
    @event.update!(
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/csv-test",
      ticket_tiers: [
        { "name" => "General Admission", "amount_cents" => 5000 },
        { "name" => "VIP", "amount_cents" => 10000 }
      ]
    )
    @user = users(:verified_user)
    @invitation = event_invitations(:verified_user_launch)
    ensure_active_member(@user)
    @service = ActblueCsvImportService.new(event: @event)
  end

  # ── happy path ───────────────────────────────────────────────────────────

  test "processes a single row with a matching tier and donor email" do
    csv = <<~CSV
      Receipt ID,Amount,Donor Email,Donor Name
      AB-CSV-1,50.00,#{@user.email_address},Test User
    CSV

    result = @service.import(csv)

    assert_equal 1, result.processed
    assert_equal 1, result.matched
    assert_equal 0, result.skipped
    assert_empty result.errors

    @invitation.reload
    assert_equal "paid", @invitation.payment_status
    assert_equal "AB-CSV-1", @invitation.actblue_receipt_id
    assert_equal 5000, @invitation.amount_cents
    assert_equal "General Admission", @invitation.actblue_tier_name
  end

  test "handles multiple rows for multiple members" do
    admin = users(:admin_user)
    ensure_active_member(admin)

    csv = <<~CSV
      Receipt ID,Amount,Donor Email,Donor Name
      AB-CSV-2,50.00,#{@user.email_address},Verified User
      AB-CSV-3,100.00,#{admin.email_address},Admin User
    CSV

    result = @service.import(csv)

    assert_equal 2, result.processed
    assert_equal 2, result.matched
    assert_empty result.errors

    assert_equal "paid", EventInvitation.find_by(event: @event, user: @user).payment_status
    assert_equal "paid", EventInvitation.find_by(event: @event, user: admin).payment_status
  end

  # ── column variants ─────────────────────────────────────────────────────

  test "accepts alternate column headers (Order Number / Email / Contribution Amount)" do
    csv = <<~CSV
      Order Number,Contribution Amount,Email,Name
      AB-CSV-4,"$100.00",#{@user.email_address},Test
    CSV

    result = @service.import(csv)

    assert_equal 1, result.matched
    assert_equal 10000, @invitation.reload.amount_cents
    assert_equal "VIP", @invitation.actblue_tier_name
  end

  test "parses dollar signs and commas in amount" do
    # $1,500 doesn't match a configured tier — ends up as custom_amount — but
    # we still want to verify the amount parsing itself works.
    csv = <<~CSV
      Receipt ID,Amount,Donor Email
      AB-CSV-5,"$1,500.00",#{@user.email_address}
    CSV

    result = @service.import(csv)

    assert_equal 1, result.processed
    # custom_amount is an error row (not "processed")
    assert_equal 0, result.matched
    assert_equal 1, result.errors.size
    assert_match "custom_amount", result.errors.first
  end

  # ── skip + error rows ───────────────────────────────────────────────────

  test "skips rows without a receipt ID" do
    csv = <<~CSV
      Receipt ID,Amount,Donor Email
      ,50.00,#{@user.email_address}
    CSV

    result = @service.import(csv)

    assert_equal 1, result.processed
    assert_equal 0, result.matched
    assert_equal 1, result.skipped
    assert_empty result.errors
  end

  test "reports unmatched_no_user for unknown donor emails" do
    csv = <<~CSV
      Receipt ID,Amount,Donor Email,Donor Name
      AB-CSV-6,50.00,stranger-#{SecureRandom.hex(4)}@example.com,Stranger
    CSV

    result = @service.import(csv)

    assert_equal 1, result.processed
    assert_equal 0, result.matched
    assert_equal 1, result.errors.size
    assert_match "unmatched_no_user", result.errors.first
  end

  test "auto-confirms non-member donors who pay a recognized tier" do
    # Non-members no longer go to review for tier-matching payments — they
    # auto-confirm as paying guests. The "Non-member" pill in the admin list
    # derives from user.display_member_status, not invitation state.
    @user.membership.delete
    @user.reload

    csv = <<~CSV
      Receipt ID,Amount,Donor Email
      AB-CSV-7,50.00,#{@user.email_address}
    CSV

    result = @service.import(csv)

    assert_equal 1, result.processed
    assert_equal 1, result.matched
    assert_empty result.errors
  end

  test "reports custom_amount for members paying an unknown tier amount" do
    csv = <<~CSV
      Receipt ID,Amount,Donor Email
      AB-CSV-8,75.00,#{@user.email_address}
    CSV

    result = @service.import(csv)

    assert_equal 1, result.processed
    assert_equal 0, result.matched
    assert_match "custom_amount", result.errors.first
  end

  # ── robustness ──────────────────────────────────────────────────────────

  test "handles malformed CSV gracefully without crashing" do
    malformed = "Receipt ID,Amount\n\"unclosed quote,50.00"

    result = @service.import(malformed)

    assert result.errors.any? { |e| e.include?("Malformed CSV") }
  end

  test "handles empty CSV" do
    result = @service.import("")

    assert_equal 0, result.processed
    assert_equal 0, result.matched
    assert_empty result.errors
  end

  private

  def ensure_active_member(user)
    return unless user
    if user.membership
      user.membership.update_column(:status, "active") unless user.membership.status == "active"
    else
      now = Time.current
      ActiveRecord::Base.connection.execute(<<~SQL)
        INSERT INTO memberships (user_id, status, created_at, updated_at)
        VALUES (#{user.id}, 'active', '#{now.to_fs(:db)}', '#{now.to_fs(:db)}')
      SQL
      user.reload
    end
  end
end
