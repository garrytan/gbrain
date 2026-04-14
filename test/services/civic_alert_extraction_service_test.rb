require "test_helper"

class CivicAlertExtractionServiceTest < ActiveSupport::TestCase
  setup do
    @meeting = meetings(:scheduled_meeting)
    @adapter = mock("adapter")

    # Create some agenda items
    @meeting.meeting_agenda_items.destroy_all
    @meeting.meeting_agenda_items.create!(
      number: "1", title: "Housing Overlay District Proposal", description: "Zoning changes for D5",
      summary: "Would fast-track housing projects", status: "scheduled", channel: channels(:housing)
    )
    @meeting.meeting_agenda_items.create!(
      number: "2", title: "Roll Call", description: "Attendance", status: "scheduled"
    )
    @meeting.meeting_agenda_items.create!(
      number: "3", title: "$15M Police Overtime Budget Transfer",
      description: "Mid-year reappropriation from salaries to overtime", status: "scheduled"
    )
  end

  test "extract! creates CivicAlert records from agenda items" do
    future_date = 14.days.from_now.strftime("%Y-%m-%d")
    llm_response = {
      content: [
        { action: "create", agenda_item_number: "1", headline: "D5 Zoning Overhaul Could Fast-Track 500 Units", summary: "Residents should attend", score: 85, cta_text: "Attend hearing", issue_framing: "Housing production", action_deadline: future_date },
        { action: "create", agenda_item_number: "3", headline: "$15M Police Budget Shift Without Debate", summary: "Overtime vs hiring", score: 72, cta_text: "Contact supervisor", issue_framing: "Public safety spending", action_deadline: future_date }
      ].to_json
    }

    @adapter.stubs(:chat).returns(llm_response)
    ContentChunk.stubs(:search).returns([])

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)

    assert_difference "CivicAlert.count", 2 do
      alerts = service.extract!
      assert_equal 2, alerts.compact.length
    end

    alert = CivicAlert.find_by(headline: "D5 Zoning Overhaul Could Fast-Track 500 Units")
    assert_equal @meeting, alert.meeting
    assert_equal 85, alert.score
    assert_equal channels(:housing), alert.channel
    assert_equal "1", alert.meeting_agenda_item.number
    assert_equal "Attend hearing", alert.cta_text
    assert_equal "Housing production", alert.issue_framing
    assert alert.action_deadline.present?
  end

  test "extract! reads from minutes and transcript when available" do
    minutes_source = ContentSource.create!(
      source_url: "https://test.com/minutes.pdf", source_type: "pdf_document",
      raw_content: "The committee voted 5-2 to approve the housing overlay.",
      crawl_status: "crawl_complete"
    )
    transcript_source = ContentSource.create!(
      source_url: "https://test.com/transcript", source_type: "article",
      raw_content: ">> SUPERVISOR CHAN This housing overlay will displace 200 families.",
      crawl_status: "crawl_complete"
    )
    @meeting.update!(minutes_content_source: minutes_source, transcript_content_source: transcript_source)

    captured_prompt = nil
    @adapter.stubs(:chat).with { |kwargs|
      captured_prompt = kwargs[:messages].first[:content]
      true
    }.returns({ content: [{ action: "create", headline: "Test", summary: "Test", score: 80, cta_text: "Attend", issue_framing: "Test", action_deadline: 14.days.from_now.strftime("%Y-%m-%d") }].to_json })
    ContentChunk.stubs(:search).returns([])

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)
    service.extract!

    assert captured_prompt.include?("Agenda Items")
    assert captured_prompt.include?("Official Minutes")
    assert captured_prompt.include?("Meeting Transcript")
    assert captured_prompt.include?("voted 5-2")
    assert captured_prompt.include?("displace 200 families")
  end

  test "extract! updates existing alerts instead of duplicating" do
    existing = @meeting.civic_alerts.create!(
      headline: "Housing Overlay Vote Tuesday",
      summary: "Old summary from agenda only",
      score: 75,
      meeting_agenda_item: @meeting.meeting_agenda_items.find_by(number: "1"),
      channel: channels(:housing)
    )

    llm_response = {
      content: [
        { action: "update", existing_alert_id: existing.id, headline: "Housing Overlay Vote Tuesday — Chan Warns of 200 Displaced Families", summary: "Updated with transcript context", score: 90, action_deadline: 14.days.from_now.strftime("%Y-%m-%d") }
      ].to_json
    }

    @adapter.stubs(:chat).returns(llm_response)
    ContentChunk.stubs(:search).returns([])

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)

    assert_no_difference "CivicAlert.count" do
      service.extract!
    end

    existing.reload
    assert_equal "Housing Overlay Vote Tuesday — Chan Warns of 200 Displaced Families", existing.headline
    assert_equal "Updated with transcript context", existing.summary
    assert_equal 90, existing.score
  end

  test "extract! handles mix of creates and updates" do
    existing = @meeting.civic_alerts.create!(headline: "Old Alert", summary: "Old", score: 60)

    future_date = 14.days.from_now.strftime("%Y-%m-%d")
    llm_response = {
      content: [
        { action: "update", existing_alert_id: existing.id, headline: "Updated Alert", summary: "New info", score: 70, action_deadline: future_date },
        { action: "create", headline: "Brand New Alert", summary: "From transcript", score: 85, agenda_item_number: "3", cta_text: "Attend", issue_framing: "Budget", action_deadline: future_date }
      ].to_json
    }

    @adapter.stubs(:chat).returns(llm_response)
    ContentChunk.stubs(:search).returns([])

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)

    assert_difference "CivicAlert.count", 1 do
      alerts = service.extract!
      assert_equal 2, alerts.length
    end

    existing.reload
    assert_equal "Updated Alert", existing.headline
    assert CivicAlert.exists?(headline: "Brand New Alert")
  end

  test "extract! falls back to create when update references nonexistent alert" do
    llm_response = {
      content: [
        { action: "update", existing_alert_id: 99999, headline: "Orphaned Update", summary: "Test", score: 70, cta_text: "Attend", issue_framing: "Test", action_deadline: 14.days.from_now.strftime("%Y-%m-%d") }
      ].to_json
    }

    @adapter.stubs(:chat).returns(llm_response)
    ContentChunk.stubs(:search).returns([])

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)

    assert_difference "CivicAlert.count", 1 do
      service.extract!
    end

    assert CivicAlert.exists?(headline: "Orphaned Update")
  end

  test "extract! passes existing alerts to LLM prompt" do
    @meeting.civic_alerts.create!(headline: "Previously Flagged Item", summary: "From agenda", score: 70)

    captured_prompt = nil
    @adapter.stubs(:chat).with { |kwargs|
      captured_prompt = kwargs[:messages].first[:content]
      true
    }.returns({ content: [].to_json })
    ContentChunk.stubs(:search).returns([])

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)
    service.extract!

    assert captured_prompt.include?("Existing Alerts")
    assert captured_prompt.include?("Previously Flagged Item")
  end

  test "extract! returns empty array when no content available" do
    @meeting.meeting_agenda_items.destroy_all

    service = CivicAlertExtractionService.new(@meeting)
    alerts = service.extract!
    assert_equal [], alerts
  end

  test "extract! handles LLM returning no parseable JSON" do
    @adapter.stubs(:chat).returns({ content: "I couldn't parse the content." })
    ContentChunk.stubs(:search).returns([])

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)

    alerts = service.extract!
    assert_equal [], alerts
  end

  test "extract! skips alerts with past deadlines" do
    llm_response = {
      content: [{ action: "create", headline: "Past Event", summary: "Already happened", score: 85, cta_text: "Attend", issue_framing: "Budget", action_deadline: 3.days.ago.strftime("%Y-%m-%d") }].to_json
    }

    @adapter.stubs(:chat).returns(llm_response)
    ContentChunk.stubs(:search).returns([])

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)

    assert_no_difference "CivicAlert.count" do
      alerts = service.extract!
      assert_equal 0, alerts.compact.length
    end
  end

  test "extract! deduplicates across offices by headline" do
    other_meeting = meetings(:adjourned_meeting)
    future_date = 14.days.from_now.strftime("%Y-%m-%d")
    other_meeting.civic_alerts.create!(
      headline: "Budget Vote April 21", summary: "Existing", score: 80,
      cta_text: "Attend", action_deadline: 14.days.from_now
    )

    llm_response = {
      content: [{ action: "create", headline: "Budget Vote April 21", summary: "Same event different meeting", score: 90, cta_text: "Attend hearing", issue_framing: "Budget", action_deadline: future_date }].to_json
    }

    @adapter.stubs(:chat).returns(llm_response)
    ContentChunk.stubs(:search).returns([])

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)

    assert_no_difference "CivicAlert.count" do
      alerts = service.extract!
      assert_equal 1, alerts.compact.length
    end

    # Score should be updated to the higher value
    other_meeting.civic_alerts.first.reload
    assert_equal 90, other_meeting.civic_alerts.first.score
  end

  test "extract! dismisses low-score alerts" do
    llm_response = {
      content: [{ action: "create", agenda_item_number: "2", headline: "Standard Roll Call", summary: "Routine", score: 20, cta_text: "None", issue_framing: "None", action_deadline: 14.days.from_now.strftime("%Y-%m-%d") }].to_json
    }

    @adapter.stubs(:chat).returns(llm_response)
    ContentChunk.stubs(:search).returns([])

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)
    service.extract!

    alert = CivicAlert.last
    assert alert.dismissed?
  end

  test "extract! handles RAG search failure gracefully" do
    llm_response = {
      content: [{ action: "create", headline: "Test Alert", summary: "Test", score: 80, agenda_item_number: "1", cta_text: "Attend", issue_framing: "Test", action_deadline: 14.days.from_now.strftime("%Y-%m-%d") }].to_json
    }

    @adapter.stubs(:chat).returns(llm_response)
    ContentChunk.stubs(:search).raises(StandardError.new("DB down"))

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)

    alerts = service.extract!
    assert_equal 1, alerts.length
  end

  test "RAG queries include both agenda item titles and transcript speaker names" do
    transcript_source = ContentSource.create!(
      source_url: "https://test.com/transcript", source_type: "article",
      raw_content: ">> SUPERVISOR CHAN spoke about housing. >> SUPERVISOR WALTON dissented.",
      crawl_status: "crawl_complete"
    )
    @meeting.update!(transcript_content_source: transcript_source)

    ContentChunk.stubs(:search).returns([])
    @adapter.stubs(:chat).returns({ content: [].to_json })

    service = CivicAlertExtractionService.new(@meeting)
    service.instance_variable_set(:@adapter, @adapter)

    queries = service.send(:build_rag_queries)
    assert queries.include?("Housing Overlay District Proposal"), "Should include agenda item title"
    assert queries.include?("Chan") || queries.include?("Walton"), "Should include speaker names from transcript"
  end
end
