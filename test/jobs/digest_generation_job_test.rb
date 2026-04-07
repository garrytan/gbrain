require "test_helper"

class DigestGenerationJobTest < ActiveSupport::TestCase
  test "uses default queue" do
    assert_equal "default", DigestGenerationJob.new.queue_name
  end

  test "calls DigestGenerationService" do
    service = mock("service")
    service.expects(:generate!).with("weekly", "cron")
    DigestGenerationService.expects(:new).returns(service)

    DigestGenerationJob.perform_now("weekly", "cron")
  end

  test "defaults to daily and manual" do
    service = mock("service")
    service.expects(:generate!).with("daily", "manual")
    DigestGenerationService.expects(:new).returns(service)

    DigestGenerationJob.perform_now
  end
end
