require "test_helper"

class SaveAskedQuestionsJobTest < ActiveSupport::TestCase
  test "delegates to SaveAskedQuestionsService" do
    email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "generated",
      generated_body: "What brought you here?\n\n-Garry"
    )

    SaveAskedQuestionsService.any_instance.expects(:extract!).once

    SaveAskedQuestionsJob.perform_now(email.id)
  end

  test "handles missing email gracefully" do
    assert_nothing_raised do
      SaveAskedQuestionsJob.perform_now(999999)
    end
  end
end
