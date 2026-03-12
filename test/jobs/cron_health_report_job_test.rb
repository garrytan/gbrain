require "test_helper"

class CronHealthReportJobTest < ActiveSupport::TestCase
  include ActionMailer::TestHelper
  test "sends health report email to admins" do
    report = {
      date: Date.current.to_s,
      total_tasks: 22, total_runs: 47, successes: 45, failures_count: 2,
      failures: [], overdue: [], outliers: [], tasks: [],
      cost_summary: { total_dollars: 1.23, by_service: {}, call_counts: {} }
    }

    CronHealthReportService.any_instance.stubs(:generate).returns(report)

    assert_emails 1 do
      CronHealthReportJob.perform_now
    end
  end
end
