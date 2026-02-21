require "test_helper"

class ExtractAdminEditMemoriesJobTest < ActiveSupport::TestCase
  test "delegates to AdminEditMemoryExtractor" do
    admin = users(:admin_user)
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "approved",
      generated_body: "Thanks!",
      final_body: "Kevin is great, I know him personally. Welcome!",
      edited_by: admin
    )
    email.compute_diff!

    AdminEditMemoryExtractor.any_instance.expects(:extract!).once

    ExtractAdminEditMemoriesJob.perform_now(email.id)
  end

  test "handles missing email gracefully" do
    assert_nothing_raised do
      ExtractAdminEditMemoriesJob.perform_now(999999)
    end
  end
end
