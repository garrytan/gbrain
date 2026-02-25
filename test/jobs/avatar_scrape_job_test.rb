require "test_helper"

class AvatarScrapeJobTest < ActiveSupport::TestCase
  test "perform calls AvatarScraperService for the user" do
    user = users(:regular_user)
    AvatarScraperService.expects(:scrape_for_user).with(user).once

    AvatarScrapeJob.perform_now(user.id)
  end

  test "perform silently returns when user does not exist" do
    AvatarScraperService.expects(:scrape_for_user).never

    AvatarScrapeJob.perform_now(-999)
  end

  test "job is queued on default queue" do
    assert_equal "default", AvatarScrapeJob.new.queue_name
  end
end
