require "test_helper"

class ElectionDiscoveryJobTest < ActiveSupport::TestCase
  test "job is defined with correct cron key" do
    assert_equal "election-discovery", ElectionDiscoveryJob::CRON_KEY
    assert_equal 4320, ElectionDiscoveryJob::CRON_MONITOR_INTERVAL
  end

  test "perform_cron runs discovery and sends email when new items found" do
    result = {
      stages: { vote_smart: { status: "ok" } },
      totals: { races: 1, candidates: 2, measures: 0 },
      errors: [],
      diff: {
        new_races: [{ id: 1, name: "Test Race" }],
        new_measures: [],
        updated_records: []
      },
      change_log: ["New race: Test Race"]
    }

    ElectionDiscoveryService.any_instance.stubs(:discover!).returns(result)
    AdminMailer.stubs(:election_discovery_summary).returns(stub(deliver_later: true))

    job = ElectionDiscoveryJob.new
    job.perform_cron

    # Verify email was triggered (1 new race > 0)
    AdminMailer.expects(:election_discovery_summary).with(result).returns(stub(deliver_later: true)).once
    job.perform_cron
  end

  test "perform_cron skips email when no new items or errors" do
    result = {
      stages: {},
      totals: { races: 0, candidates: 0, measures: 0 },
      errors: [],
      diff: { new_races: [], new_measures: [], updated_records: [] },
      change_log: []
    }

    ElectionDiscoveryService.any_instance.stubs(:discover!).returns(result)
    AdminMailer.expects(:election_discovery_summary).never

    job = ElectionDiscoveryJob.new
    job.perform_cron
  end
end
