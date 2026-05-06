require "test_helper"

class DigestGenerationJobTest < ActiveSupport::TestCase
  test "uses default queue" do
    assert_equal "default", DigestGenerationJob.new.queue_name
  end

  test "calls DigestGenerationService with Current.newsroom set from newsroom_slug" do
    service = mock("service")
    service.expects(:generate!).with("weekly", "cron")
    DigestGenerationService.expects(:new).returns(service)

    DigestGenerationJob.perform_now("weekly", "cron", newsroom_slug: "garrys-list")
  end

  test "defaults frequency=daily and triggered_by=manual" do
    service = mock("service")
    service.expects(:generate!).with("daily", "manual")
    DigestGenerationService.expects(:new).returns(service)

    DigestGenerationJob.perform_now(newsroom_slug: "garrys-list")
  end

  # Pin the contract: a caller that forgot to pass newsroom_slug must fail
  # loudly, not silently fall back to a default newsroom.
  test "raises when newsroom_slug is missing" do
    assert_raises(ActiveRecord::RecordNotFound) do
      DigestGenerationJob.perform_now("daily", "manual")
    end
  end

  test "raises when newsroom_slug doesn't match a real newsroom" do
    assert_raises(ActiveRecord::RecordNotFound) do
      DigestGenerationJob.perform_now("daily", "manual", newsroom_slug: "nonexistent")
    end
  end
end
