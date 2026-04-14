require "test_helper"

class Admin::ActblueCsvImportsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @event = events(:launch_party)
    @event.update!(
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/test",
      ticket_tiers: [
        { "name" => "General Admission", "amount_cents" => 5000 }
      ]
    )
    @user = users(:verified_user)
    @invitation = event_invitations(:verified_user_launch)
    ensure_active_member(@user)

    sign_in_as users(:admin_user)
  end

  test "imports CSV and redirects with notice" do
    # Match by donor email + tier amount under the new member-first processor.
    csv_content = <<~CSV
      Receipt ID,Amount,Donor Email,Donor Name
      AB-3001,50.00,#{@user.email_address},Verified User
    CSV

    Tempfile.create(["payments", ".csv"]) do |f|
      f.write(csv_content)
      f.rewind
      file = Rack::Test::UploadedFile.new(f.path, "text/csv")

      post admin_event_actblue_csv_imports_path(@event), params: { csv_file: file }
    end

    assert_redirected_to admin_event_path(@event)
    assert_match "1 payments matched", flash[:notice]
    assert_equal "paid", @invitation.reload.payment_status
  end

  test "redirects with alert when no file selected" do
    post admin_event_actblue_csv_imports_path(@event)

    assert_redirected_to admin_event_path(@event)
    assert_match "select a CSV", flash[:alert]
  end

  test "requires admin authentication" do
    sign_out

    csv_content = "Receipt ID,Amount\nAB-3002,50.00\n"

    Tempfile.create(["payments", ".csv"]) do |f|
      f.write(csv_content)
      f.rewind
      file = Rack::Test::UploadedFile.new(f.path, "text/csv")

      post admin_event_actblue_csv_imports_path(@event), params: { csv_file: file }
    end

    assert_response :redirect # redirects to login
    assert_equal "unpaid", @invitation.reload.payment_status
  end

  private

  def ensure_active_member(user)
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
