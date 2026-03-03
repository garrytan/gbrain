require "test_helper"

class GeoipRefreshJobTest < ActiveSupport::TestCase
  test "includes CronRunnable with correct constants" do
    assert GeoipRefreshJob.include?(CronRunnable)
    assert_equal "geoip-refresh-weekly", GeoipRefreshJob::CRON_KEY
    assert_equal 10080, GeoipRefreshJob::CRON_MONITOR_INTERVAL
  end

  test "perform_cron calls download_from_maxmind! then upload_to_s3!" do
    mock_service = mock("service")
    sequence = sequence("refresh_order")
    mock_service.expects(:download_from_maxmind!).once.in_sequence(sequence)
    mock_service.expects(:upload_to_s3!).once.in_sequence(sequence).returns("https://cdn.example.com/geoip/GeoLite2-City.mmdb")
    GeoipRefreshService.stubs(:new).returns(mock_service)

    job = GeoipRefreshJob.new
    job.perform_cron
  end

  test "perform_cron propagates errors from service" do
    mock_service = mock("service")
    mock_service.expects(:download_from_maxmind!).raises(RuntimeError, "MaxMind rate limited")
    GeoipRefreshService.stubs(:new).returns(mock_service)

    job = GeoipRefreshJob.new
    assert_raises(RuntimeError, /MaxMind rate limited/) { job.perform_cron }
  end
end
