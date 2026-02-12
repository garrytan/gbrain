require "test_helper"

class RagSyncJobTest < ActiveSupport::TestCase
  test "queue assignment is bulk" do
    assert_equal "bulk", RagSyncJob.new.queue_name
  end
end
