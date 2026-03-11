require "test_helper"

class Admin::BlockedAccountsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    @hydrated = blocked_accounts(:hydrated_account)
  end

  # Index

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_blocked_accounts_path
    assert_response :not_found
  end

  test "index renders successfully" do
    get admin_blocked_accounts_path
    assert_response :success
    assert_select "h1", "Block & Mute List"
  end

  test "index search by username" do
    get admin_blocked_accounts_path(q: "badactor")
    assert_response :success
  end

  test "index filter by status" do
    get admin_blocked_accounts_path(status: "hydrated")
    assert_response :success
  end

  test "index filter by source" do
    get admin_blocked_accounts_path(source: "blocked")
    assert_response :success

    get admin_blocked_accounts_path(source: "muted")
    assert_response :success

    get admin_blocked_accounts_path(source: "both")
    assert_response :success
  end

  test "index shows blocked and muted counts in header" do
    get admin_blocked_accounts_path
    assert_response :success
    assert_select "span.admin-text-light", /blocked/
    assert_select "span.admin-text-light", /muted/
  end

  test "index shows B badge for blocked accounts" do
    get admin_blocked_accounts_path
    assert_response :success
    assert_select "span[title='Blocked']", text: "B"
  end

  test "index shows M badge for muted accounts" do
    get admin_blocked_accounts_path
    assert_response :success
    assert_select "span[title='Muted']", text: "M"
  end

  test "index filter by tag" do
    @hydrated.update!(tags: ["troll"], tag_source: "llm", classified_at: Time.current)
    get admin_blocked_accounts_path(tag: "troll")
    assert_response :success
  end

  # Show

  test "show displays account detail" do
    get admin_blocked_account_path(@hydrated)
    assert_response :success
    assert_select "h1", /badactor/
  end

  test "show displays Blocked badge for blocked account" do
    get admin_blocked_account_path(@hydrated)
    assert_response :success
    assert_select "span.admin-badge", text: "Blocked"
  end

  test "show displays Muted badge for muted account" do
    muted = blocked_accounts(:muted_account)
    get admin_blocked_account_path(muted)
    assert_response :success
    assert_select "span.admin-badge", text: "Muted"
    # muted_account has blocked_by_garrytan: false, so no Blocked badge
    assert_select "span.admin-badge", text: "Blocked", count: 0
  end

  test "show displays member matches" do
    match = block_list_matches(:match_one)
    get admin_blocked_account_path(match.blocked_account)
    assert_response :success
  end

  # Update

  test "update saves notes" do
    patch admin_blocked_account_path(@hydrated), params: {
      blocked_account: { notes: "Suspicious account" }
    }
    assert_redirected_to admin_blocked_account_path(@hydrated)
    assert_equal "Suspicious account", @hydrated.reload.notes
  end

  test "update saves tags and sets admin source and classified_at" do
    assert_nil @hydrated.classified_at
    patch admin_blocked_account_path(@hydrated), params: {
      blocked_account: { tags: ["troll"] }
    }
    assert_redirected_to admin_blocked_account_path(@hydrated)
    @hydrated.reload
    assert_equal ["troll"], @hydrated.tags
    assert_equal "admin", @hydrated.tag_source
    assert_not_nil @hydrated.classified_at
  end

  test "update with blank tag does not set admin source" do
    @hydrated.update!(tags: ["troll"], tag_source: "llm", classified_at: Time.current)
    patch admin_blocked_account_path(@hydrated), params: {
      blocked_account: { tags: [""] }
    }
    assert_redirected_to admin_blocked_account_path(@hydrated)
    @hydrated.reload
    assert_equal ["troll"], @hydrated.tags
    assert_equal "llm", @hydrated.tag_source
  end

  test "update rejects invalid tags" do
    patch admin_blocked_account_path(@hydrated), params: {
      blocked_account: { tags: ["invalid_tag"] }
    }
    assert_redirected_to admin_blocked_account_path(@hydrated)
    assert_match(/invalid/, flash[:alert])
  end

  # Actions

  test "sync_and_process enqueues full pipeline job" do
    assert_enqueued_with(job: BlocklistSyncJob) do
      post sync_and_process_admin_blocked_accounts_path
    end
    assert_redirected_to admin_blocked_accounts_path
  end

  test "sync_and_process writes queued state to cache" do
    with_memory_cache do
      post sync_and_process_admin_blocked_accounts_path
      pipeline = Rails.cache.read(BlocklistSyncJob::PIPELINE_CACHE_KEY)
      assert_equal "queued", pipeline[:stage]
      assert_not_nil pipeline[:started_at]
    end
  end

  test "sync_and_process rejects when pipeline already running" do
    CronLog.create!(task_key: "blocklist-sync-daily", status: "running", started_at: 1.minute.ago)

    assert_no_enqueued_jobs(only: BlocklistSyncJob) do
      post sync_and_process_admin_blocked_accounts_path
    end
    assert_redirected_to admin_blocked_accounts_path
    assert_equal "Pipeline already running.", flash[:notice]
  end

  # Pipeline status

  test "pipeline_status returns idle when no cache" do
    get pipeline_status_admin_blocked_accounts_path, as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "idle", data["stage"]
    assert_equal 0, data["blocks_fetched"]
  end

  test "pipeline_status returns running state from cache" do
    with_memory_cache do
      Rails.cache.write(BlocklistSyncJob::PIPELINE_CACHE_KEY, {
        stage: "syncing_blocks", started_at: Time.current, stage_started_at: Time.current,
        blocks_fetched: 42
      }, expires_in: 2.hours)

      get pipeline_status_admin_blocked_accounts_path, as: :json
      assert_response :success
      data = JSON.parse(response.body)
      assert_equal "syncing_blocks", data["stage"]
      assert_equal 42, data["blocks_fetched"]
      assert_not_nil data["started_at"]
    end
  end

  test "pipeline_status merges enrich and classify progress" do
    with_memory_cache do
      Rails.cache.write(BlocklistSyncJob::PIPELINE_CACHE_KEY, {
        stage: "enriching", started_at: Time.current, stage_started_at: Time.current
      }, expires_in: 2.hours)
      Rails.cache.write("block_list_enrich_progress", { enriched: 10, total: 100, started_at: Time.current }, expires_in: 1.hour)
      Rails.cache.write("block_list_classify_progress", { classified: 5, total: 50, started_at: Time.current }, expires_in: 1.hour)

      get pipeline_status_admin_blocked_accounts_path, as: :json
      data = JSON.parse(response.body)
      assert_equal "enriching", data["stage"]
      assert_equal 10, data["enriched"]
      assert_equal 100, data["enrich_total"]
      assert_equal 5, data["classified"]
      assert_equal 50, data["classify_total"]
    end
  end

  private

  def with_memory_cache
    original_cache = Rails.cache
    Rails.cache = ActiveSupport::Cache::MemoryStore.new
    yield
  ensure
    Rails.cache = original_cache
  end
end
