require "test_helper"

class KnowledgeGapServiceTest < ActiveSupport::TestCase
  setup do
    @user1 = users(:verified_user)
    @user2 = users(:regular_user)

    # Create unlinked memories across multiple users
    @mem1 = create_memory(@user1, "issue", "Concerned about BART reliability and funding")
    @mem2 = create_memory(@user1, "politician", "Thinks Mayor Breed handled COVID well")
    @mem3 = create_memory(@user2, "issue", "BART is always late and dirty")
    @mem4 = create_memory(@user2, "group", "Follows GrowSF on social media")
    @mem5 = create_memory(@user1, "expertise", "Deep knowledge of BART board politics")

    @llm_response = {
      content: [
        {
          "entity_name" => "BART",
          "entity_type" => "issue",
          "memory_ids" => [@mem1.id, @mem3.id, @mem5.id],
          "summary" => "Users discuss BART reliability, funding, and board politics"
        },
        {
          "entity_name" => "London Breed",
          "entity_type" => "politician",
          "memory_ids" => [@mem2.id],
          "summary" => "Users mention Mayor Breed's COVID response"
        }
      ].to_json
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(@llm_response)
  end

  test "happy path - unlinked memories yield clustered results with correct counts" do
    service = KnowledgeGapService.new(since: 1.day.ago)
    results = service.detect

    assert_equal 2, results.size

    bart_gap = results.first
    assert_equal "BART", bart_gap[:entity_name]
    assert_equal "issue", bart_gap[:entity_type]
    assert_equal 3, bart_gap[:mention_count]
    assert_equal 2, bart_gap[:user_count]
    assert_equal 3, bart_gap[:sample_contexts].size
  end

  test "results sorted by mention_count DESC" do
    service = KnowledgeGapService.new(since: 1.day.ago)
    results = service.detect

    assert results.first[:mention_count] >= results.last[:mention_count]
  end

  test "threshold - fewer than 3 memories returns empty" do
    # Clean all unlinked memories in relevant categories (including fixtures)
    UserMemory.where(channel_id: nil, category: KnowledgeGapService::RELEVANT_CATEGORIES).destroy_all
    # Create only 2 (below threshold of 3)
    create_memory(@user1, "issue", "One memory")
    create_memory(@user2, "issue", "Two memories")

    service = KnowledgeGapService.new(since: 1.day.ago)
    results = service.detect

    assert_empty results
  end

  test "LLM returns nonexistent memory_ids - graceful handling" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: [{ "entity_name" => "Ghost", "entity_type" => "issue", "memory_ids" => [999999], "summary" => "n/a" }].to_json
    })

    service = KnowledgeGapService.new(since: 1.day.ago)
    results = service.detect

    assert_empty results
  end

  test "handles JSON wrapped in markdown code fences" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "```json\n[{\"entity_name\": \"BART\", \"entity_type\": \"issue\", \"memory_ids\": [#{@mem1.id}, #{@mem3.id}], \"summary\": \"BART discussion\"}]\n```"
    })

    service = KnowledgeGapService.new(since: 1.day.ago)
    results = service.detect

    assert_equal 1, results.size
    assert_equal "BART", results.first[:entity_name]
  end

  test "malformed JSON returns empty" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "not json at all" })

    service = KnowledgeGapService.new(since: 1.day.ago)
    results = service.detect

    assert_empty results
  end

  test "only scans correct categories" do
    # Create a 'personal' memory (not in RELEVANT_CATEGORIES)
    personal = create_memory(@user1, "personal", "Lives in the Mission")

    service = KnowledgeGapService.new(since: 1.day.ago)

    # Verify only relevant categories are fetched
    memories = service.send(:fetch_unlinked_memories)
    assert_not memories.map(&:id).include?(personal.id)
  end

  test "only scans active memories" do
    @mem1.update!(superseded: true)

    service = KnowledgeGapService.new(since: 1.day.ago)
    memories = service.send(:fetch_unlinked_memories)

    assert_not memories.map(&:id).include?(@mem1.id)
  end

  test "since parameter filters correctly" do
    @mem1.update_columns(created_at: 60.days.ago)

    service = KnowledgeGapService.new(since: 30.days.ago)
    memories = service.send(:fetch_unlinked_memories)

    assert_not memories.map(&:id).include?(@mem1.id)
    assert memories.map(&:id).include?(@mem3.id)
  end

  test "excludes memories that are linked to channels" do
    channel = channels(:housing)
    @mem1.update!(channel: channel)

    service = KnowledgeGapService.new(since: 1.day.ago)
    memories = service.send(:fetch_unlinked_memories)

    assert_not memories.map(&:id).include?(@mem1.id)
  end

  private

  def create_memory(user, category, content)
    user.memories.create!(
      memory_type: "fact",
      category: category,
      content: content,
      confidence: 80
    )
  end
end
