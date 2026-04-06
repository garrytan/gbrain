require "test_helper"

class MeetingStoryExtractionServiceTest < ActiveSupport::TestCase
  setup do
    @sample_text = <<~TEXT
      Summary of Board of Supervisors Meeting, March 24, 2026.

      SUPERVISOR CHAN introduced a resolution condemning ICE enforcement at SFO.
      Chan stated: "we do not, absolutely not, aid or support any immigration action
      by the federal agency in our city."

      SUPERVISOR WALTON cast the sole dissent on the StarChase GPS tracking policy,
      voting no on a 9-1 vote. Walton warned that "safety cannot come at the expense
      of our fundamental rights."

      The Board approved a $34.36M budget reappropriation from SFPD salaries to
      overtime, reflecting unfilled permanent positions.
    TEXT
  end

  test "initializes with text and meeting_title" do
    service = MeetingStoryExtractionService.new(text: @sample_text, meeting_title: "BOS Mar 24")
    assert_instance_of MeetingStoryExtractionService, service
  end

  test "extract! returns array of cluster hashes" do
    mock_response = {
      tool_use: [{
        input: {
          "clusters" => [
            {
              "headline" => "Chan Condemns ICE at SFO",
              "angle" => "sanctuary city",
              "why_interesting" => "Supervisor accuses SFPD of shielding federal agents",
              "worthiness_score" => 85,
              "article_ids" => [],
              "evidence_preview" => [{ "title" => "Chan quote", "key_quote" => "we do not aid ICE" }],
              "editorial_brief" => "Chan introduced a resolution..."
            }
          ]
        }
      }]
    }

    adapter = mock("adapter")
    llm = LlmClient.new(adapter: adapter)
    adapter.stubs(:chat).returns(mock_response)

    service = MeetingStoryExtractionService.new(text: @sample_text, meeting_title: "BOS Mar 24")
    service.instance_variable_set(:@llm, llm)

    # Stub RAG search to avoid DB dependency
    ContentChunk.stubs(:search).returns([])

    clusters = service.extract!

    assert_kind_of Array, clusters
    assert_equal 1, clusters.length

    cluster = clusters.first.with_indifferent_access
    assert_equal "Chan Condemns ICE at SFO", cluster[:headline]
    assert_equal 85, cluster[:worthiness_score]
    assert_equal "sanctuary city", cluster[:angle]
  end

  test "extract! returns empty array when LLM returns no clusters" do
    mock_response = { tool_use: [{ input: { "clusters" => [] } }] }

    adapter = mock("adapter")
    adapter.stubs(:chat).returns(mock_response)
    llm = LlmClient.new(adapter: adapter)

    service = MeetingStoryExtractionService.new(text: @sample_text, meeting_title: "BOS Mar 24")
    service.instance_variable_set(:@llm, llm)
    ContentChunk.stubs(:search).returns([])

    clusters = service.extract!
    assert_equal [], clusters
  end

  test "extract! handles RAG search failure gracefully" do
    mock_response = {
      tool_use: [{
        input: {
          "clusters" => [{
            "headline" => "Test Story",
            "worthiness_score" => 80,
            "article_ids" => []
          }]
        }
      }]
    }

    adapter = mock("adapter")
    adapter.stubs(:chat).returns(mock_response)
    llm = LlmClient.new(adapter: adapter)

    service = MeetingStoryExtractionService.new(text: @sample_text, meeting_title: "BOS Mar 24")
    service.instance_variable_set(:@llm, llm)
    ContentChunk.stubs(:search).raises(StandardError.new("DB connection lost"))

    # Should not raise — graceful fallback
    clusters = service.extract!
    assert_equal 1, clusters.length
  end

  test "build_rag_queries extracts supervisor names from text" do
    service = MeetingStoryExtractionService.new(text: @sample_text, meeting_title: "BOS Mar 24")
    ContentChunk.stubs(:search).returns([])

    queries = service.send(:build_rag_queries)
    assert queries.include?("Chan"), "Should extract 'Chan' from SUPERVISOR CHAN"
    assert queries.include?("Walton"), "Should extract 'Walton' from SUPERVISOR WALTON"
  end

  test "build_rag_queries extracts commissioner names" do
    text = "COMMISSIONER MOORE voted no. COMMISSIONER BRAUN voted yes."
    service = MeetingStoryExtractionService.new(text: text, meeting_title: "Planning")
    ContentChunk.stubs(:search).returns([])

    queries = service.send(:build_rag_queries)
    assert queries.include?("Moore")
    assert queries.include?("Braun")
  end

  test "build_rag_queries filters out common non-name words" do
    text = "SUPERVISOR PRESENT called the roll. SUPERVISOR THANK you."
    service = MeetingStoryExtractionService.new(text: text, meeting_title: "Test")
    ContentChunk.stubs(:search).returns([])

    queries = service.send(:build_rag_queries)
    refute queries.include?("Present")
    refute queries.include?("Thank")
  end

  test "build_rag_queries sorts by frequency" do
    text = ("SUPERVISOR CHAN " * 20) + ("SUPERVISOR WALTON " * 5) + ("SUPERVISOR DORSEY " * 1)
    service = MeetingStoryExtractionService.new(text: text, meeting_title: "Test")
    ContentChunk.stubs(:search).returns([])

    queries = service.send(:build_rag_queries)
    chan_idx = queries.index("Chan")
    walton_idx = queries.index("Walton")
    assert chan_idx < walton_idx, "Chan (20 mentions) should rank before Walton (5 mentions)"
  end

  test "prompt includes meeting title" do
    service = MeetingStoryExtractionService.new(text: "test", meeting_title: "BOS Mar 24, 2026")
    prompt = service.send(:build_prompt, "")
    assert prompt.include?("BOS Mar 24, 2026")
  end

  test "prompt includes RAG context section when provided" do
    service = MeetingStoryExtractionService.new(text: "test", meeting_title: "Test")
    prompt = service.send(:build_prompt, "Garry Tan tweeted about Chan being a liar")
    assert prompt.include?("What We Already Know")
    assert prompt.include?("Garry Tan tweeted about Chan being a liar")
  end

  test "prompt omits RAG context section when empty" do
    service = MeetingStoryExtractionService.new(text: "test", meeting_title: "Test")
    prompt = service.send(:build_prompt, "")
    refute prompt.include?("What We Already Know")
  end
end
