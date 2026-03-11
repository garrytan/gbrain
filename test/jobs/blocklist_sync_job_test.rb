require "test_helper"

class BlocklistSyncJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
  end

  teardown do
    Rails.cache = @original_cache
  end

  test "perform_cron syncs both block and mute lists" do
    admin = users(:admin_user)
    SocialConnection.create!(
      user: admin,
      provider: "x",
      uid: "12345",
      username: "garrytan",
      access_token: "encrypted_token",
      refresh_token: "encrypted_refresh",
      token_expires_at: 1.hour.from_now,
      verified_at: Time.current
    )

    mock_service = mock("blocklist_service")
    mock_service.stubs(:enable_verbose_logging!)
    result = BlocklistService::Result.new(created: 1, updated: 0, sync_skipped: 0, errors: 0, total_fetched: 1)

    # Expect both block and mute syncs (use has_entry for list_type since connection is re-fetched inside job)
    mock_service.expects(:sync).with(has_entry(list_type: :block)).returns(result)
    mock_service.expects(:sync).with(has_entry(list_type: :mute)).returns(result)

    BlocklistService.stubs(:new).returns(mock_service)

    job = BlocklistSyncJob.new
    assert_enqueued_with(job: BlockListEnrichmentJob) do
      job.perform_cron
    end
  end

  test "perform_cron skips when no admin X connection found" do
    # Ensure no matching connection exists
    SocialConnection.where(username: "garrytan").delete_all

    job = BlocklistSyncJob.new
    # Should not raise, just log and return
    assert_nothing_raised do
      job.perform_cron
    end
  end

  test "perform_cron writes pipeline progress through sync stages" do
    admin = users(:admin_user)
    SocialConnection.create!(
      user: admin, provider: "x", uid: "12345", username: "garrytan",
      access_token: "encrypted_token", refresh_token: "encrypted_refresh",
      token_expires_at: 1.hour.from_now, verified_at: Time.current
    )

    mock_service = mock("blocklist_service")
    mock_service.stubs(:enable_verbose_logging!)
    block_result = BlocklistService::Result.new(created: 5, updated: 2, sync_skipped: 0, errors: 0, total_fetched: 100)
    mute_result = BlocklistService::Result.new(created: 3, updated: 1, sync_skipped: 0, errors: 0, total_fetched: 50)

    mock_service.expects(:sync).with(has_entry(list_type: :block)).returns(block_result)
    mock_service.expects(:sync).with(has_entry(list_type: :mute)).returns(mute_result)
    BlocklistService.stubs(:new).returns(mock_service)

    job = BlocklistSyncJob.new
    job.perform_cron

    pipeline = Rails.cache.read(BlocklistSyncJob::PIPELINE_CACHE_KEY)
    assert_not_nil pipeline
    assert_not_nil pipeline[:started_at]
    assert_equal 100, pipeline[:blocks_fetched]
    assert_equal 50, pipeline[:mutes_fetched]
  end

  test "update_pipeline_stage merges stage into existing data" do
    Rails.cache.write(BlocklistSyncJob::PIPELINE_CACHE_KEY, {
      stage: "syncing_blocks", started_at: Time.current, blocks_fetched: 100
    }, expires_in: 2.hours)

    BlocklistSyncJob.update_pipeline_stage("enriching")

    pipeline = Rails.cache.read(BlocklistSyncJob::PIPELINE_CACHE_KEY)
    assert_equal "enriching", pipeline[:stage]
    assert_equal 100, pipeline[:blocks_fetched] # preserved
    assert_not_nil pipeline[:stage_started_at]
  end
end
