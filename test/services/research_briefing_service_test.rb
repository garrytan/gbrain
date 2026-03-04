require "test_helper"

class ResearchBriefingServiceTest < ActiveSupport::TestCase
  setup do
    @bundle = content_bundles(:thread_bundle)
    @research = {
      evidence_inventory: [
        { fact: "Violent crime down 27%", source: "sfchronicle.com", type: "statistic" },
        { fact: "Tent count at 165", source: "sfstandard.com", type: "statistic" },
        { fact: "73% approve of Lurie", source: "sfchronicle.com", type: "statistic" }
      ],
      key_facts: ["Office vacancy at 35%", "Car break-ins at 22-year low"],
      prior_takes: [
        { topic: "SF Recovery", position: "Cautiously optimistic", source: "garrytan.com", quote: "The city is coming back" }
      ],
      related_context: [
        { topic: "AI Boom", summary: "Venture funding returns to SF", source: "techcrunch.com" }
      ],
      source_density: "rich",
      weakest_point: "No data on school enrollment trends"
    }
    @outline = {
      hook: "San Francisco's partial comeback",
      article_type: "policy_argument",
      sections: [
        { header: "Crime & Public Safety", theme: "Dramatic improvement in crime statistics" },
        { header: "Fiscal Structure", theme: "Budget challenges and downtown vacancies" }
      ]
    }

    # Stub LLM response with a valid briefing
    @mock_briefing_response = {
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "compile_research_briefing",
        input: {
          topic_summary: "San Francisco shows signs of recovery after years of dysfunction.",
          sections: [
            {
              title: "Crime & Public Safety",
              summary: "Crime statistics show dramatic improvement across multiple categories.",
              items: [
                {
                  type: "statistic",
                  content: "Violent crime down 27% year-over-year",
                  source_url: "https://sfchronicle.com/crime-stats",
                  source_label: "SF Chronicle"
                },
                {
                  type: "quote",
                  content: "We're turning this city around",
                  source_url: "https://sfstandard.com/lurie-interview",
                  source_label: "SF Standard",
                  speaker: "Daniel Lurie"
                }
              ],
              media: [{ media_id: 999, description: "Crime statistics chart" }],
              sources: [{ url: "https://sfchronicle.com/crime-stats", domain: "sfchronicle.com" }]
            }
          ],
          key_figures: [
            {
              name: "Daniel Lurie",
              role: "Mayor of San Francisco",
              key_facts: ["73% approval rating", "Heir to Levi Strauss fortune"],
              key_quotes: ["We're turning this city around"],
              source_urls: ["https://sfstandard.com/lurie-interview"]
            }
          ],
          open_questions: [
            {
              question: "Will the AI boom sustain downtown recovery?",
              context: "Office vacancies remain at 35% despite new AI startups."
            }
          ],
          narrative_threads: [
            {
              angle: "Bloomberg-style pragmatism vs. resurgent Left",
              supporting_evidence: ["Lurie's moderate majority", "Preston voted out but Fielder voted in"],
              potential_strength: "strong"
            }
          ]
        }
      }]
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(@mock_briefing_response)
  end

  test "generate! returns structured briefing hash" do
    service = ResearchBriefingService.new(@bundle, research: @research, outline: @outline)
    result = service.generate!

    assert_kind_of Hash, result
    assert result.key?("topic_summary")
    assert result.key?("sections")
    assert result.key?("key_figures")
    assert result.key?("open_questions")
    assert result.key?("narrative_threads")
  end

  test "generate! normalizes sections with string keys" do
    service = ResearchBriefingService.new(@bundle, research: @research, outline: @outline)
    result = service.generate!

    section = result["sections"].first
    assert_equal "Crime & Public Safety", section["title"]
    assert_equal "Crime statistics show dramatic improvement across multiple categories.", section["summary"]
    assert_kind_of Array, section["items"]
    assert_kind_of Array, section["media"]
    assert_kind_of Array, section["sources"]
  end

  test "generate! normalizes items with correct types" do
    service = ResearchBriefingService.new(@bundle, research: @research, outline: @outline)
    result = service.generate!

    items = result["sections"].first["items"]
    stat = items.find { |i| i["type"] == "statistic" }
    quote = items.find { |i| i["type"] == "quote" }

    assert_equal "Violent crime down 27% year-over-year", stat["content"]
    assert_equal "https://sfchronicle.com/crime-stats", stat["source_url"]
    assert_equal "SF Chronicle", stat["source_label"]

    assert_equal "We're turning this city around", quote["content"]
    assert_equal "Daniel Lurie", quote["speaker"]
  end

  test "generate! normalizes key_figures" do
    service = ResearchBriefingService.new(@bundle, research: @research, outline: @outline)
    result = service.generate!

    figure = result["key_figures"].first
    assert_equal "Daniel Lurie", figure["name"]
    assert_equal "Mayor of San Francisco", figure["role"]
    assert_includes figure["key_facts"], "73% approval rating"
    assert_includes figure["key_quotes"], "We're turning this city around"
  end

  test "generate! normalizes open_questions" do
    service = ResearchBriefingService.new(@bundle, research: @research, outline: @outline)
    result = service.generate!

    question = result["open_questions"].first
    assert_equal "Will the AI boom sustain downtown recovery?", question["question"]
    assert question["context"].present?
  end

  test "generate! normalizes narrative_threads" do
    service = ResearchBriefingService.new(@bundle, research: @research, outline: @outline)
    result = service.generate!

    thread = result["narrative_threads"].first
    assert_equal "Bloomberg-style pragmatism vs. resurgent Left", thread["angle"]
    assert_equal "strong", thread["potential_strength"]
    assert_kind_of Array, thread["supporting_evidence"]
  end

  test "generate! returns nil when tool_use is empty" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "I can't do this", tool_use: nil })

    service = ResearchBriefingService.new(@bundle, research: @research, outline: @outline)
    result = service.generate!

    assert_nil result
  end

  test "generate! handles missing optional fields gracefully" do
    # Response with only required fields (topic_summary, sections)
    minimal_response = {
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "compile_research_briefing",
        input: {
          topic_summary: "Minimal briefing.",
          sections: [{
            title: "Only Section",
            summary: "Brief summary.",
            items: [{ type: "statistic", content: "One stat", source_url: "https://example.com", source_label: "Example" }]
          }]
        }
      }]
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(minimal_response)

    service = ResearchBriefingService.new(@bundle, research: @research, outline: @outline)
    result = service.generate!

    assert_equal "Minimal briefing.", result["topic_summary"]
    assert_equal 1, result["sections"].length
    assert_equal [], result["key_figures"]
    assert_equal [], result["open_questions"]
    assert_equal [], result["narrative_threads"]
  end

  test "generate! strips nil optional item fields" do
    service = ResearchBriefingService.new(@bundle, research: @research, outline: @outline)
    result = service.generate!

    # The statistic item should not have a "speaker" key (it's nil)
    stat = result["sections"].first["items"].find { |i| i["type"] == "statistic" }
    refute stat.key?("speaker"), "Statistic items should not have speaker field"
  end

  test "generate! accepts associated_bundles" do
    associated = content_bundles(:single_bundle)
    service = ResearchBriefingService.new(@bundle, research: @research, outline: @outline, associated_bundles: [associated])
    result = service.generate!

    assert_kind_of Hash, result
  end

  test "generate! works with nil research" do
    service = ResearchBriefingService.new(@bundle, research: nil, outline: @outline)
    # Should not raise, just produce prompt without research findings
    result = service.generate!
    assert_kind_of Hash, result
  end

  test "generate! works with nil outline" do
    service = ResearchBriefingService.new(@bundle, research: @research, outline: nil)
    result = service.generate!
    assert_kind_of Hash, result
  end
end
