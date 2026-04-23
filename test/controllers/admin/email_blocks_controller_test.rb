require "test_helper"

class Admin::EmailBlocksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin

    @event = events(:launch_party)

    @event_run = GenericEmailRun.create!(
      name: "Event-attached Run",
      event: @event,
      email_type: "save_the_date",
      status: "pending",
      audience_filter: { "audience_choice" => "event_invite_list" },
      total_count: 0,
      triggered_by: "manual",
      blocks: default_blocks
    )

    @generic_run = GenericEmailRun.create!(
      name: "Test Run",
      email_type: "initial_invite",
      status: "pending",
      audience_filter: { "membership_status" => ["member"] },
      blocks: default_blocks
    )
  end

  def default_blocks
    [
      { "id" => SecureRandom.uuid, "type" => "ai", "instructions" => "say hi" },
      { "id" => SecureRandom.uuid, "type" => "text", "content" => "-Garry", "style" => "signature" }
    ]
  end

  def base_params(run)
    { runnable_type: run.class.name, runnable_id: run.id }
  end

  # ─── Create ─────────────────────────────────────────────

  test "create text block on event run" do
    assert_difference -> { @event_run.reload.blocks.length }, 1 do
      post admin_email_blocks_path(**base_params(@event_run)),
        params: { block_type: "text", content: "Hello world" },
        as: :turbo_stream
    end
    assert_response :success
    assert_equal "Hello world", @event_run.reload.blocks.last["content"]
  end

  test "create cta block on generic run" do
    assert_difference -> { @generic_run.reload.blocks.length }, 1 do
      post admin_email_blocks_path(**base_params(@generic_run)),
        params: { block_type: "cta", label: "Tickets", url: "https://example.org" },
        as: :turbo_stream
    end
    assert_response :success
  end

  test "create rejects unknown block type" do
    post admin_email_blocks_path(**base_params(@event_run)),
      params: { block_type: "bogus" },
      as: :turbo_stream
    assert_response :unprocessable_entity
  end

  # ─── Update ─────────────────────────────────────────────

  test "update text block content" do
    block = @event_run.blocks.find { |b| b["type"] == "text" }
    patch admin_email_block_path(**base_params(@event_run), id: block["id"]),
      params: { content: "updated content" },
      as: :turbo_stream
    assert_response :success
    updated = @event_run.reload.blocks.find { |b| b["id"] == block["id"] }
    assert_equal "updated content", updated["content"]
  end

  # ─── Destroy ────────────────────────────────────────────

  test "destroy text block" do
    block = @generic_run.blocks.find { |b| b["type"] == "text" }
    assert_difference -> { @generic_run.reload.blocks.length }, -1 do
      delete admin_email_block_path(**base_params(@generic_run), id: block["id"]),
        as: :turbo_stream
    end
    assert_response :success
  end

  test "destroy allows deleting the only ai block (static run)" do
    # Static runs (zero AI blocks) are supported — writer services short-circuit
    # the LLM. The controller no longer refuses this delete.
    block = @event_run.blocks.find { |b| b["type"] == "ai" }
    assert_difference -> { @event_run.reload.blocks.length }, -1 do
      delete admin_email_block_path(**base_params(@event_run), id: block["id"]),
        as: :turbo_stream
    end
    assert_response :success
    assert_equal 0, @event_run.reload.blocks.count { |b| b["type"] == "ai" }
  end

  # ─── Reorder ────────────────────────────────────────────

  test "reorder blocks" do
    ids = @event_run.blocks.map { |b| b["id"] }.reverse
    post admin_reorder_email_blocks_path(**base_params(@event_run)),
      params: { block_ids: ids },
      as: :turbo_stream
    assert_response :success
    assert_equal ids, @event_run.reload.blocks.map { |b| b["id"] }
  end

  # ─── Editable gate ──────────────────────────────────────

  test "refuses mutations when run is not editable" do
    @generic_run.update_column(:status, "ready_for_review")
    post admin_email_blocks_path(**base_params(@generic_run)),
      params: { block_type: "text", content: "x" },
      as: :turbo_stream
    assert_response :unprocessable_entity
  end

  # ─── Whitelist ─────────────────────────────────────────

  test "rejects unknown runnable type" do
    post "/admin/block_runs/User/1/email_blocks",
      params: { block_type: "text" },
      as: :turbo_stream
    assert_response :not_found
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
