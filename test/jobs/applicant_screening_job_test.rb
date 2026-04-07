require "test_helper"

class ApplicantScreeningJobTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "score_applicant",
        input: {
          affinity_score: 42,
          reasoning: "Test",
          flags: [],
          recommendation: "approve"
        }
      }]
    })
  end

  test "perform calls screening service" do
    ApplicantScreeningService.any_instance.expects(:run).once

    ApplicantScreeningJob.perform_now(@user.id)
  end

  test "job is queued on low queue" do
    assert_equal "default", ApplicantScreeningJob.new.queue_name
  end
end
