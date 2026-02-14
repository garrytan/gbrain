require "test_helper"

class DigestGenerationJobTest < ActiveSupport::TestCase
  test "uses low queue" do
    assert_equal "low", DigestGenerationJob.new.queue_name
  end

  test "calls DigestGenerationService" do
    service = mock("service")
    service.expects(:generate!).with("weekly", "cron")
    DigestGenerationService.expects(:new).returns(service)

    DigestGenerationJob.perform_now("weekly", "cron")
  end

  test "defaults to weekly and manual" do
    service = mock("service")
    service.expects(:generate!).with("weekly", "manual")
    DigestGenerationService.expects(:new).returns(service)

    DigestGenerationJob.perform_now
  end
end
