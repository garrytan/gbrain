require "test_helper"

class BlockedAccountTest < ActiveSupport::TestCase
  test "requires x_user_id" do
    ba = BlockedAccount.new(x_user_id: nil)
    assert_not ba.valid?
    assert_includes ba.errors[:x_user_id], "can't be blank"
  end

  test "x_user_id must be unique" do
    existing = blocked_accounts(:hydrated_account)
    ba = BlockedAccount.new(x_user_id: existing.x_user_id)
    assert_not ba.valid?
    assert_includes ba.errors[:x_user_id], "has already been taken"
  end

  test "validates hydration_status" do
    ba = BlockedAccount.new(x_user_id: "new_id", hydration_status: "invalid")
    assert_not ba.valid?
    assert_includes ba.errors[:hydration_status], "is not included in the list"
  end

  test "default values" do
    ba = BlockedAccount.new(x_user_id: "new_id")
    assert_equal "pending", ba.hydration_status
    assert ba.blocked_by_garrytan
    assert_not ba.muted_by_garrytan
  end

  test "scopes" do
    assert_includes BlockedAccount.pending, blocked_accounts(:pending_account)
    assert_includes BlockedAccount.hydrated, blocked_accounts(:hydrated_account)
    assert_includes BlockedAccount.suspended, blocked_accounts(:suspended_account)
    assert_includes BlockedAccount.not_found, blocked_accounts(:not_found_account)
  end

  test "muted_by_garrytan scope" do
    muted = blocked_accounts(:muted_account)
    assert_includes BlockedAccount.muted_by_garrytan, muted
    assert_not_includes BlockedAccount.blocked_by_garrytan, muted
  end

  test "normalized_display_name" do
    ba = blocked_accounts(:hydrated_account)
    assert_equal "bad actor", ba.normalized_display_name

    ba_nil = blocked_accounts(:pending_account)
    assert_nil ba_nil.normalized_display_name
  end

  test "hydrated?" do
    assert blocked_accounts(:hydrated_account).hydrated?
    assert_not blocked_accounts(:pending_account).hydrated?
  end

  test "tags validation accepts valid tags" do
    ba = blocked_accounts(:hydrated_account)
    ba.tags = ["political_opposition", "troll"]
    assert ba.valid?
  end

  test "tags validation rejects invalid tags" do
    ba = blocked_accounts(:hydrated_account)
    ba.tags = ["political_opposition", "made_up_tag"]
    assert_not ba.valid?
    assert ba.errors[:tags].first.include?("made_up_tag")
  end

  test "tags validation allows empty array" do
    ba = blocked_accounts(:hydrated_account)
    ba.tags = []
    assert ba.valid?
  end

  test "classified and unclassified scopes" do
    ba = blocked_accounts(:hydrated_account)
    assert_includes BlockedAccount.unclassified, ba

    ba.update!(classified_at: Time.current, tags: ["troll"], tag_source: "llm")
    assert_includes BlockedAccount.classified, ba
    assert_not_includes BlockedAccount.unclassified, ba
  end

  test "tagged scope" do
    ba = blocked_accounts(:hydrated_account)
    ba.update!(tags: ["political_opposition", "troll"], tag_source: "llm", classified_at: Time.current)

    assert_includes BlockedAccount.tagged("political_opposition"), ba
    assert_includes BlockedAccount.tagged("troll"), ba
    assert_not_includes BlockedAccount.tagged("spam_bot"), ba
  end

  test "enriched and unenriched scopes" do
    ba = blocked_accounts(:hydrated_account)
    assert_includes BlockedAccount.unenriched, ba

    ba.update!(enriched_at: Time.current, diarized_summary: "A political commentator")
    assert_includes BlockedAccount.enriched, ba
    assert_not_includes BlockedAccount.unenriched, ba
  end

  test "followers_count extracts from public_metrics" do
    ba = blocked_accounts(:hydrated_account)
    assert_equal 5000, ba.followers_count

    ba_nil = blocked_accounts(:pending_account)
    assert_equal 0, ba_nil.followers_count
  end

  test "has_many block_list_matches" do
    ba = blocked_accounts(:hydrated_account)
    assert_respond_to ba, :block_list_matches
  end
end
