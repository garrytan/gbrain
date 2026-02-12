require "test_helper"

class BlocklistServiceTest < ActiveSupport::TestCase
  setup do
    @service = BlocklistService.new
  end

  # ── import ──────────────────────────────────────────────────

  test "import parses block.js format and creates BlockedAccounts" do
    file = Tempfile.new(["block", ".js"])
    file.write('window.YTD.block.part0 = [{"blocking":{"accountId":"111"}},{"blocking":{"accountId":"222"}}]')
    file.rewind

    result = @service.import(file.path)

    assert_equal 2, result.imported
    assert_equal 0, result.skipped
    assert BlockedAccount.exists?(x_user_id: "111")
    assert BlockedAccount.exists?(x_user_id: "222")

    ba = BlockedAccount.find_by(x_user_id: "111")
    assert ba.blocked_by_garrytan
    assert_equal "pending", ba.hydration_status
  ensure
    file&.close!
  end

  test "import skips entries without accountId" do
    file = Tempfile.new(["block", ".js"])
    file.write('window.YTD.block.part0 = [{"blocking":{"accountId":"111"}},{"blocking":{}}]')
    file.rewind

    result = @service.import(file.path)

    assert_equal 1, result.imported
    assert_equal 0, result.skipped
  ensure
    file&.close!
  end

  test "import counts already-existing accounts in imported total" do
    BlockedAccount.create!(x_user_id: "111", blocked_by_garrytan: true, hydration_status: "pending")

    file = Tempfile.new(["block", ".js"])
    file.write('window.YTD.block.part0 = [{"blocking":{"accountId":"111"}},{"blocking":{"accountId":"222"}}]')
    file.rewind

    result = @service.import(file.path)

    # find_or_create_by! finds existing record without error; skipped only on RecordNotUnique race
    assert_equal 2, result.imported
    assert_equal 0, result.skipped
    assert_equal 2, BlockedAccount.where(x_user_id: %w[111 222]).count
  ensure
    file&.close!
  end

  test "import handles flat entry format without blocking wrapper" do
    file = Tempfile.new(["block", ".js"])
    file.write('window.YTD.block.part0 = [{"accountId":"333"}]')
    file.rewind

    result = @service.import(file.path)

    assert_equal 1, result.imported
    assert BlockedAccount.exists?(x_user_id: "333")
  ensure
    file&.close!
  end

  # ── hydrate ─────────────────────────────────────────────────

  test "hydrate updates pending accounts with API data" do
    ba = blocked_accounts(:pending_account)

    api = mock("api")
    api.expects(:lookup_users_by_ids).with([ba.x_user_id]).returns([
      {
        "id" => ba.x_user_id,
        "username" => "hydrated_user",
        "name" => "Hydrated User",
        "description" => "Now hydrated",
        "profile_image_url" => "https://example.com/img.jpg",
        "public_metrics" => { "followers_count" => 500 }
      }
    ])

    result = @service.hydrate(api: api)

    assert_equal 1, result.hydrated
    assert_equal 0, result.not_found

    ba.reload
    assert_equal "hydrated_user", ba.username
    assert_equal "Hydrated User", ba.display_name
    assert_equal "hydrated", ba.hydration_status
    assert_not_nil ba.hydrated_at
  end

  test "hydrate marks missing accounts as not_found" do
    ba = blocked_accounts(:pending_account)

    api = mock("api")
    api.expects(:lookup_users_by_ids).with([ba.x_user_id]).returns([])

    result = @service.hydrate(api: api)

    assert_equal 0, result.hydrated
    assert_equal 1, result.not_found

    ba.reload
    assert_equal "not_found", ba.hydration_status
  end

  test "hydrate returns zero counts when nothing pending" do
    BlockedAccount.pending.delete_all

    result = @service.hydrate

    assert_equal 0, result.hydrated
    assert_equal 0, result.not_found
  end

  test "hydrate retries on rate limit" do
    ba = blocked_accounts(:pending_account)

    api = mock("api")
    response = { "x-rate-limit-reset" => (Time.now.to_i + 60).to_s }
    rate_limit_error = XApiService::RateLimitError.new("rate limited", response, retry_count: 0)

    api.stubs(:lookup_users_by_ids).with([ba.x_user_id])
      .raises(rate_limit_error).then
      .returns([{ "id" => ba.x_user_id, "username" => "user", "name" => "User", "description" => "", "profile_image_url" => nil, "public_metrics" => {} }])

    @service.stubs(:sleep)
    result = @service.hydrate(api: api)

    assert_equal 1, result.hydrated
  end

  test "hydrate skips batch on api error" do
    ba = blocked_accounts(:pending_account)

    api = mock("api")
    api.expects(:lookup_users_by_ids).raises(XApiService::ApiError.new("server error"))

    result = @service.hydrate(api: api)

    assert_equal 0, result.hydrated
    assert_equal 0, result.not_found
  end

  # ── sync ────────────────────────────────────────────────────

  test "sync creates new blocked accounts from API" do
    conn = mock("connection")
    conn.stubs(:fresh_access_token!).returns("token123")
    conn.stubs(:username).returns("garrytan")
    conn.stubs(:uid).returns("12345")

    api = mock("api")
    api.expects(:fetch_blocked_users).with(has_entry(user_id: "12345")).yields([
      { "id" => "new_1", "username" => "blocked1", "name" => "Blocked One", "description" => "bio1", "profile_image_url" => "https://img.com/1.jpg", "public_metrics" => { "followers_count" => 100 } },
      { "id" => "new_2", "username" => "blocked2", "name" => "Blocked Two", "description" => "bio2", "profile_image_url" => "https://img.com/2.jpg", "public_metrics" => {} }
    ])

    result = @service.sync(connection: conn, api: api, staleness: nil)

    assert_equal 2, result.created
    assert_equal 0, result.updated
    assert_equal 0, result.sync_skipped
    assert_equal 0, result.errors
    assert_equal 2, result.total_fetched

    ba = BlockedAccount.find_by(x_user_id: "new_1")
    assert_equal "blocked1", ba.username
    assert_equal "hydrated", ba.hydration_status
    assert ba.blocked_by_garrytan
  end

  test "sync updates existing blocked accounts" do
    existing = blocked_accounts(:hydrated_account)

    conn = mock("connection")
    conn.stubs(:fresh_access_token!).returns("token123")
    conn.stubs(:username).returns("garrytan")
    conn.stubs(:uid).returns("12345")

    api = mock("api")
    api.expects(:fetch_blocked_users).with(has_entry(user_id: "12345")).yields([
      { "id" => existing.x_user_id, "username" => "newhandle", "name" => "New Name", "description" => "updated bio", "profile_image_url" => "https://new.com/img.jpg", "public_metrics" => { "followers_count" => 9999 } }
    ])

    result = @service.sync(connection: conn, api: api, staleness: nil)

    assert_equal 0, result.created
    assert_equal 1, result.updated

    existing.reload
    assert_equal "newhandle", existing.username
    assert_equal "New Name", existing.display_name
  end

  test "sync raises when token cannot be obtained" do
    conn = mock("connection")
    conn.stubs(:fresh_access_token!).returns(nil)

    assert_raises(RuntimeError, /Could not get valid token/) do
      @service.sync(connection: conn)
    end
  end

  test "sync skips recently synced accounts" do
    existing = blocked_accounts(:hydrated_account)
    existing.update!(hydrated_at: 1.hour.ago) # within 24h staleness window

    conn = mock("connection")
    conn.stubs(:fresh_access_token!).returns("token123")
    conn.stubs(:username).returns("garrytan")
    conn.stubs(:uid).returns("12345")

    api = mock("api")
    api.expects(:fetch_blocked_users).with(has_entry(user_id: "12345")).yields([
      { "id" => existing.x_user_id, "username" => "newhandle", "name" => "New Name", "description" => "updated bio", "profile_image_url" => "https://new.com/img.jpg", "public_metrics" => { "followers_count" => 9999 } }
    ])

    result = @service.sync(connection: conn, api: api, staleness: 24.hours)

    assert_equal 0, result.created
    assert_equal 0, result.updated
    assert_equal 1, result.sync_skipped

    existing.reload
    assert_equal "badactor", existing.username # unchanged
  end

  test "sync updates stale accounts" do
    existing = blocked_accounts(:hydrated_account)
    existing.update!(hydrated_at: 2.days.ago) # older than 24h staleness window

    conn = mock("connection")
    conn.stubs(:fresh_access_token!).returns("token123")
    conn.stubs(:username).returns("garrytan")
    conn.stubs(:uid).returns("12345")

    api = mock("api")
    api.expects(:fetch_blocked_users).with(has_entry(user_id: "12345")).yields([
      { "id" => existing.x_user_id, "username" => "newhandle", "name" => "New Name", "description" => "updated bio", "profile_image_url" => "https://new.com/img.jpg", "public_metrics" => { "followers_count" => 9999 } }
    ])

    result = @service.sync(connection: conn, api: api, staleness: 24.hours)

    assert_equal 0, result.created
    assert_equal 1, result.updated
    assert_equal 0, result.sync_skipped

    existing.reload
    assert_equal "newhandle", existing.username
  end

  test "sync early terminates when full page already synced" do
    # Create accounts that look recently synced
    BlockedAccount.create!(x_user_id: "early_1", username: "u1", hydration_status: "hydrated", hydrated_at: 1.hour.ago, blocked_by_garrytan: true)
    BlockedAccount.create!(x_user_id: "early_2", username: "u2", hydration_status: "hydrated", hydrated_at: 1.hour.ago, blocked_by_garrytan: true)

    conn = mock("connection")
    conn.stubs(:fresh_access_token!).returns("token123")
    conn.stubs(:username).returns("garrytan")
    conn.stubs(:uid).returns("12345")

    page1 = [
      { "id" => "early_1", "username" => "u1", "name" => "U1", "description" => "", "profile_image_url" => nil, "public_metrics" => {} },
      { "id" => "early_2", "username" => "u2", "name" => "U2", "description" => "", "profile_image_url" => nil, "public_metrics" => {} }
    ]
    page2 = [
      { "id" => "new_99", "username" => "new99", "name" => "New", "description" => "", "profile_image_url" => nil, "public_metrics" => {} }
    ]
    api = Object.new
    api.define_singleton_method(:fetch_blocked_users) do |user_id:, on_token_refresh: nil, &block|
      block.call(page1)
      block.call(page2)
    end

    result = @service.sync(connection: conn, api: api, staleness: 24.hours)

    # Should have stopped after page 1 — all were recently synced
    assert_equal 2, result.sync_skipped
    assert_equal 0, result.created
    assert_equal 2, result.total_fetched # only page 1
    refute BlockedAccount.exists?(x_user_id: "new_99") # page 2 never processed
  end

  test "sync re-syncs all when staleness is nil (FORCE)" do
    existing = blocked_accounts(:hydrated_account)
    existing.update!(hydrated_at: 1.minute.ago) # very recent

    conn = mock("connection")
    conn.stubs(:fresh_access_token!).returns("token123")
    conn.stubs(:username).returns("garrytan")
    conn.stubs(:uid).returns("12345")

    api = mock("api")
    api.expects(:fetch_blocked_users).with(has_entry(user_id: "12345")).yields([
      { "id" => existing.x_user_id, "username" => "force_updated", "name" => "Force Updated", "description" => "new bio", "profile_image_url" => nil, "public_metrics" => {} }
    ])

    result = @service.sync(connection: conn, api: api, staleness: nil)

    assert_equal 0, result.sync_skipped
    assert_equal 1, result.updated

    existing.reload
    assert_equal "force_updated", existing.username
  end
end
