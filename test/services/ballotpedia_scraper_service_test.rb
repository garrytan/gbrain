require "test_helper"

class BallotpediaScraperServiceTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @import = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/City_elections_in_San_Francisco"]
    )
    @service = BallotpediaScraperService.new(verbose: false)

    # Stub FirecrawlService
    FirecrawlService.stubs(:scrape).returns({
      content: sample_markdown,
      title: "City elections in San Francisco, California (2026)",
      url: "https://ballotpedia.org/City_elections_in_San_Francisco"
    })

    # Stub AnthropicAdapter to return extracted data via tool_use
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_two_races)
  end

  # ── Happy path ──

  test "imports races and candidates from a single URL" do
    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal 1, @import.results.size

    result = @import.results.first
    assert_equal "complete", result["status"]
    assert_equal 2, result["races"].size
    assert_equal 5, result["races"].sum { |r| r["candidates_imported"] }
    assert @import.races_created >= 2
    assert @import.candidates_created >= 5
    assert @import.duration_ms.present?

    # All first-import items should be "created"
    result["races"].each do |race|
      assert_equal "created", race["import_status"], "Race '#{race['name']}' should be created on first import"
      race["candidates"].each do |c|
        assert_equal "created", c["import_status"], "Candidate '#{c['name']}' should be created on first import"
      end
    end
  end

  # ── Office miss ──

  test "auto-creates unknown office and imports both races" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_bad_office)

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status

    result = @import.results.first
    assert_equal "complete", result["status"]
    # Both races succeed — unknown offices are auto-created
    assert_equal 2, result["races"].size
    assert Office.exists?(title: "Superior Court Judge")
  end

  # ── CDN 503 retry ──

  test "retries on Ballotpedia CDN 503 error and succeeds" do
    error_response = { content: "Backend fetch failed", title: "503 Backend fetch failed", url: "https://ballotpedia.org/City_elections_in_San_Francisco" }
    ok_response = { content: sample_markdown, title: "City elections in San Francisco, California (2026)", url: "https://ballotpedia.org/City_elections_in_San_Francisco" }

    FirecrawlService.unstub(:scrape)
    call_count = 0
    FirecrawlService.stubs(:scrape).with { call_count += 1; true }.returns(error_response).then.returns(ok_response)

    @service.stubs(:sleep)
    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal "complete", @import.results.first["status"]
    assert call_count >= 2, "Expected at least 2 scrape attempts, got #{call_count}"
  end

  test "falls back to Exa when Firecrawl CDN errors persist" do
    error_response = { content: "Backend fetch failed", title: "503 Backend fetch failed", url: "https://ballotpedia.org/City_elections_in_San_Francisco" }

    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).returns(error_response)

    WebSearchService.stubs(:fetch_content)
      .with("https://ballotpedia.org/City_elections_in_San_Francisco")
      .returns({ title: "City elections in San Francisco, California (2026)", url: "https://ballotpedia.org/City_elections_in_San_Francisco", content: sample_markdown })

    @service.stubs(:sleep)
    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal "complete", @import.results.first["status"]
  end

  test "fails when both Firecrawl CDN and Exa fallback fail" do
    error_response = { content: "Backend fetch failed", title: "503 Backend fetch failed", url: "https://ballotpedia.org/City_elections_in_San_Francisco" }

    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).returns(error_response)

    WebSearchService.stubs(:fetch_content).raises(WebSearchService::Error, "Exa API server error (500)")

    @service.stubs(:sleep)
    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal "failed", @import.results.first["status"]
    assert_match(/Exa fallback also failed/, @import.results.first["error"])
  end

  # ── Firecrawl failure ──

  test "marks URL as failed when scrape errors and continues" do
    @import.update!(urls: [
      "https://ballotpedia.org/bad_page",
      "https://ballotpedia.org/City_elections_in_San_Francisco"
    ])

    # First URL fails, second succeeds
    FirecrawlService.stubs(:scrape)
      .with("https://ballotpedia.org/bad_page")
      .raises(FirecrawlService::Error, "Page not found")
    FirecrawlService.stubs(:scrape)
      .with("https://ballotpedia.org/City_elections_in_San_Francisco")
      .returns({ content: sample_markdown, title: "City elections", url: "https://ballotpedia.org/City_elections_in_San_Francisco" })

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal 2, @import.results.size

    assert_equal "failed", @import.results[0]["status"]
    assert_match(/Page not found/, @import.results[0]["error"])

    assert_equal "complete", @import.results[1]["status"]
  end

  # ── Multi-election page ──

  test "handles page with races from multiple dates as separate elections" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_multi_election)

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status

    result = @import.results.first
    assert_equal 2, result["elections"].size, "Expected 2 elections (one per date)"
  end

  test "sets race_type based on extracted election type" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_multi_election)

    @service.process_import!(@import)

    # The June race is "special", the November race is "general"
    june_election = Election.find_by("date = ?", "2026-06-02")
    nov_election = Election.find_by("date = ?", "2026-11-03")

    june_race = june_election.races.first
    nov_race = nov_election.races.first

    assert_equal "special", june_race.race_type
    assert_equal "general", nov_race.race_type
  end

  # ── Idempotency ──

  test "does not create duplicate races or candidates on re-import" do
    @service.process_import!(@import)

    races_before = Race.count
    candidates_before = Candidacy.count

    # Create new import with same URL
    import2 = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/City_elections_in_San_Francisco"]
    )
    @service.process_import!(import2)

    assert_equal races_before, Race.count
    assert_equal candidates_before, Candidacy.count

    # Second import should show "unchanged" status
    import2.reload
    result = import2.results.first
    result["races"].each do |race|
      assert_equal "unchanged", race["import_status"], "Race '#{race['name']}' should be unchanged on re-import"
      race["candidates"].each do |c|
        assert_equal "unchanged", c["import_status"], "Candidate '#{c['name']}' should be unchanged on re-import"
      end
    end

    # Counters should be 0 since nothing was newly created
    assert_equal 0, import2.races_created
    assert_equal 0, import2.candidates_created
  end

  # ── Updated status detection ──

  test "marks race as updated when race_type changes" do
    # First import creates races with election_type "general"
    @service.process_import!(@import)

    # Second import with election_type changed to "special"
    import2 = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/City_elections_in_San_Francisco"]
    )
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_changed_election_type)
    @service.process_import!(import2)

    import2.reload
    result = import2.results.first
    race = result["races"].first
    assert_equal "updated", race["import_status"], "Race should be 'updated' when race_type changes"
  end

  test "marks ballot measure as updated when attributes change" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_measures)
    @service.process_import!(@import)

    # Second import with changed status
    import2 = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/City_elections_in_San_Francisco"]
    )
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_measure_updated_status)
    @service.process_import!(import2)

    import2.reload
    result = import2.results.first
    prop1 = result["ballot_measures"].find { |m| m["identifier"] == "Proposition 1" }
    assert_equal "updated", prop1["import_status"], "Measure should be 'updated' when status changes"
  end

  test "ballot measures import_status on first import is created" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_measures)
    @service.process_import!(@import)

    @import.reload
    result = @import.results.first
    result["ballot_measures"].each do |m|
      assert_equal "created", m["import_status"], "Measure '#{m['identifier']}' should be created on first import"
    end
  end

  test "ballot measures import_status on re-import with same data is unchanged" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_measures)
    @service.process_import!(@import)

    import2 = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/City_elections_in_San_Francisco"]
    )
    @service.process_import!(import2)

    import2.reload
    result = import2.results.first
    result["ballot_measures"].each do |m|
      assert_equal "unchanged", m["import_status"], "Measure '#{m['identifier']}' should be unchanged on re-import"
    end
    assert_equal 0, import2.measures_created
  end

  # ── State transitions ──

  test "per-URL Haiku errors are captured in results without failing import" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError, "API exploded")

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal 1, @import.results.size
    assert_equal "failed", @import.results.first["status"]
    assert_match(/API exploded/, @import.results.first["error"])
  end

  test "build_office_context queries offices from DB" do
    context = @service.send(:build_office_context)
    assert_match(/Board of Supervisors/, context)
    assert_match(/ca_sf/, context)
  end

  # ── Ballot measure imports ──

  test "imports ballot measures from a measure page" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_measures)

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal 2, @import.measures_created

    result = @import.results.first
    assert_equal 2, result["ballot_measures"].size

    # Check the statewide measure
    state_measure = BallotMeasure.find_by(identifier: "Proposition 1")
    assert_not_nil state_measure
    assert_equal "on_ballot", state_measure.status
    assert_equal "state_exec", state_measure.scope_key
    assert_equal "CA", state_measure.scope_value
    assert_equal "initiative", state_measure.measure_type
    assert_equal "https://ballotpedia.org/California_Prop_1_(2026)", state_measure.ballotpedia_url

    # Check the local measure
    local_measure = BallotMeasure.find_by(identifier: "Measure A")
    assert_not_nil local_measure
    assert_equal "qualified", local_measure.status
    assert_equal "local_exec", local_measure.scope_key
    assert_equal "SAN FRANCISCO", local_measure.scope_value
  end

  test "handles pages with both races and measures" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_races_and_measures)

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert @import.races_created >= 1
    assert @import.measures_created >= 1

    result = @import.results.first
    assert result["races"].size >= 1
    assert result["ballot_measures"].size >= 1
  end

  test "idempotent re-import of measures" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_measures)

    @service.process_import!(@import)
    measures_before = BallotMeasure.count

    import2 = BallotpediaImport.create!(
      user: @admin,
      urls: ["https://ballotpedia.org/City_elections_in_San_Francisco"]
    )
    @service.process_import!(import2)

    assert_equal measures_before, BallotMeasure.count
  end

  test "handles unknown jurisdiction gracefully for measures" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_unknown_jurisdiction_measure)

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status

    # Measure should still be created, just without scope
    measure = BallotMeasure.find_by(identifier: "Proposition X")
    assert_not_nil measure
    assert_nil measure.scope_key
    assert_nil measure.scope_value
  end

  # ── Candidate enrichment ──

  test "enrichment populates candidacy bio and structured data from candidate page" do
    # Use response with ballotpedia_url on candidates
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_candidate_urls)
    @service.stubs(:sleep)

    # Stub the candidate page scrape (second FirecrawlService call)
    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).with("https://ballotpedia.org/City_elections_in_San_Francisco").returns({
      content: sample_markdown,
      title: "City elections in San Francisco, California (2026)",
      url: "https://ballotpedia.org/City_elections_in_San_Francisco"
    })
    FirecrawlService.stubs(:scrape).with("https://ballotpedia.org/Stephen_Sherrill").returns({
      content: "Stephen Sherrill bio page content",
      title: "Stephen Sherrill - Ballotpedia",
      url: "https://ballotpedia.org/Stephen_Sherrill"
    })

    # Stub the Haiku calls in sequence:
    # 1st: race extraction from election page, 2nd: candidate data extraction, 3rd: bio generation
    chat_stub = sequence("chat_calls")
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_candidate_urls).once.in_sequence(chat_stub)
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_candidate_enrichment_response).once.in_sequence(chat_stub)
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_bio_response).in_sequence(chat_stub)

    @service.process_import!(@import)

    person = Person.find_by(name: "Stephen Sherrill")
    candidacy = Candidacy.find_by(person: person)

    # Enrichment data saved to candidacy
    assert candidacy.bio.present?, "Bio should be present on candidacy"
    assert candidacy.bio.length > 50, "Bio should be a full paragraph"
    assert_equal "https://www.sherrillforsf.com", candidacy.campaign_website
    assert_equal({ "twitter" => "https://twitter.com/sherrill", "facebook" => nil, "instagram" => nil, "linkedin" => nil, "youtube" => nil }, candidacy.social_links)
    assert_equal ["SF Planning Commissioner"], candidacy.previous_offices

    # Check results JSON tracks enrichment
    @import.reload
    race_result = @import.results.first["races"].first
    enriched_cand = race_result["candidates"].find { |c| c["name"] == "Stephen Sherrill" }
    assert_equal true, enriched_cand["enriched"]
    assert_includes enriched_cand["enrichment_fields"], "bio"
    assert_includes enriched_cand["enrichment_fields"], "photo_url"
  end

  test "enrich_candidates skips candidacy with existing bio" do
    person = Person.find_or_create_by!(name: "Skip Bio Test") { |p| p.party = "Nonpartisan" }
    race = Race.first
    candidacy = Candidacy.create!(person: person, race: race, bio: "Already has a bio",
                                   ballotpedia_url: "https://ballotpedia.org/Skip_Bio")

    # If enrichment is skipped, no scrape should happen
    scrape_count = 0
    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).with { scrape_count += 1; true }.returns({
      content: "bio page", title: "Test", url: "https://ballotpedia.org/Skip_Bio"
    })

    @service.send(:enrich_candidates, [{ race_id: race.id, candidates: [{ name: person.name }] }])

    assert_equal 0, scrape_count, "Should not scrape candidate page when bio already present"
    candidacy.reload
    assert_equal "Already has a bio", candidacy.bio
  end

  test "scrape failure during enrichment does not fail the import" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_candidate_urls)
    @service.stubs(:sleep)

    # Race page succeeds, candidate page fails
    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).with("https://ballotpedia.org/City_elections_in_San_Francisco").returns({
      content: sample_markdown,
      title: "City elections in San Francisco, California (2026)",
      url: "https://ballotpedia.org/City_elections_in_San_Francisco"
    })
    FirecrawlService.stubs(:scrape).with("https://ballotpedia.org/Stephen_Sherrill").raises(
      FirecrawlService::Error, "503 Backend fetch failed"
    )

    @service.process_import!(@import)

    @import.reload
    assert_equal "complete", @import.status
    assert_equal "complete", @import.results.first["status"]

    # Person should exist but without enrichment
    person = Person.find_by(name: "Stephen Sherrill")
    assert_not_nil person
    assert_nil person.bio

    # Results should show enrichment failed
    race_result = @import.results.first["races"].first
    failed_cand = race_result["candidates"].find { |c| c["name"] == "Stephen Sherrill" }
    assert_equal false, failed_cand["enriched"]
    assert_match(/503/, failed_cand["enrichment_error"])
  end

  # ── enrich_person (single candidate enrichment) ──

  test "enrich_person finds Ballotpedia page, scrapes, and populates bio" do
    person = Person.find_or_create_by!(name: "Test Candidate")
    candidacy = nil

    # Stub Exa search to return a Ballotpedia URL
    WebSearchService.unstub(:search)
    WebSearchService.stubs(:search).with(
      "Test Candidate ballotpedia",
      num_results: 3,
      include_content: false
    ).returns({
      results: [{ title: "Test Candidate - Ballotpedia", url: "https://ballotpedia.org/Test_Candidate", content: nil }],
      query: "Test Candidate ballotpedia",
      total: 1
    })

    # Stub scrape
    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).with("https://ballotpedia.org/Test_Candidate").returns({
      content: "Test Candidate bio page content",
      title: "Test Candidate - Ballotpedia",
      url: "https://ballotpedia.org/Test_Candidate"
    })

    # Stub Haiku calls in sequence: 1st = structured data extraction, 2nd = bio generation
    chat_seq = sequence("enrich_chat")
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_candidate_enrichment_response).once.in_sequence(chat_seq)
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_bio_response).in_sequence(chat_seq)

    result = @service.enrich_person(person, candidacy: candidacy)

    assert_equal :enriched, result[:status]
    assert_includes result[:fields], "bio"
    assert_includes result[:fields], "ballotpedia_url"
    assert_equal "https://ballotpedia.org/Test_Candidate", result[:ballotpedia_url]

    person.reload
    assert person.bio.present?, "Bio should be present"
    assert person.bio.length > 50, "Bio should be a full paragraph"
    assert_equal "https://ballotpedia.org/Test_Candidate", person.ballotpedia_url
  end

  test "enrich_person skips when bio already present" do
    person = Person.find_or_create_by!(name: "Has Bio")
    person.update!(bio: "Already has a bio")

    result = @service.enrich_person(person)

    assert_equal :skipped, result[:status]
  end

  test "enrich_person returns no_ballotpedia when no search results" do
    person = Person.find_or_create_by!(name: "Nobody Famous")

    WebSearchService.unstub(:search)
    WebSearchService.stubs(:search).returns({ results: [], query: "Nobody Famous ballotpedia", total: 0 })

    result = @service.enrich_person(person)

    assert_equal :no_ballotpedia, result[:status]
  end

  test "enrich_person rejects generic election page URLs and non-ballotpedia results" do
    person = Person.find_or_create_by!(name: "Generic Page Person")

    WebSearchService.unstub(:search)
    WebSearchService.stubs(:search).returns({
      results: [
        { title: "LinkedIn", url: "https://linkedin.com/in/generic-person", content: nil },
        { title: "SF Elections", url: "https://ballotpedia.org/Municipal_elections_in_San_Francisco", content: nil }
      ],
      query: "Generic Page Person ballotpedia",
      total: 2
    })

    result = @service.enrich_person(person)

    assert_equal :no_ballotpedia, result[:status]
  end

  test "enrich_person enriches candidacy fields when candidacy provided" do
    person = Person.find_or_create_by!(name: "Candidacy Enrichment Test")
    race = Race.first
    candidacy = Candidacy.create!(person: person, race: race)

    WebSearchService.unstub(:search)
    WebSearchService.stubs(:search).returns({
      results: [{ title: "Test", url: "https://ballotpedia.org/Candidacy_Test", content: nil }],
      query: "Candidacy Enrichment Test ballotpedia",
      total: 1
    })

    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).with("https://ballotpedia.org/Candidacy_Test").returns({
      content: "Bio page", title: "Test", url: "https://ballotpedia.org/Candidacy_Test"
    })

    chat_seq = sequence("enrich_chat")
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_candidate_enrichment_response).once.in_sequence(chat_seq)
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_bio_response).in_sequence(chat_seq)

    result = @service.enrich_person(person, candidacy: candidacy)

    assert_equal :enriched, result[:status]
    assert_includes result[:fields], "photo_url"
    assert_includes result[:fields], "campaign_website"
    assert_includes result[:fields], "bio"

    candidacy.reload
    assert_equal "https://ballotpedia.org/images/sherrill.jpg", candidacy.photo_url
    assert_equal "https://www.sherrillforsf.com", candidacy.campaign_website
    assert candidacy.bio.present?, "Bio should be saved on candidacy"
  end

  test "enrich_person returns error on scrape failure" do
    person = Person.find_or_create_by!(name: "Scrape Fail Person")

    WebSearchService.unstub(:search)
    WebSearchService.stubs(:search).returns({
      results: [{ title: "Test", url: "https://ballotpedia.org/Scrape_Fail", content: nil }],
      query: "Scrape Fail Person ballotpedia",
      total: 1
    })

    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).raises(FirecrawlService::Error, "Page not found")

    result = @service.enrich_person(person)

    assert_equal :error, result[:status]
    assert_match(/Page not found/, result[:message])
  end

  # ── apply_enrichment unit test ──

  test "apply_enrichment saves fields to candidacy" do
    person = Person.find_or_create_by!(name: "Apply Enrichment Test")
    race = Race.first
    candidacy = Candidacy.create!(person: person, race: race)

    candidate_data = {
      "photo_url" => "https://example.com/photo.jpg",
      "social_links" => { "twitter" => "https://twitter.com/test" },
      "campaign_website" => "https://test.com",
      "education" => ["UC Berkeley (B.A.)"],
      "previous_offices" => ["City Council"]
    }

    fields = @service.send(:apply_enrichment, candidacy, person, candidate_data)

    assert_includes fields, "photo_url"
    assert_includes fields, "social_links"
    assert_includes fields, "campaign_website"
    assert_includes fields, "education"
    assert_includes fields, "previous_offices"

    candidacy.reload
    assert_equal "https://example.com/photo.jpg", candidacy.photo_url
    assert_equal "https://test.com", candidacy.campaign_website
    assert_equal ["UC Berkeley (B.A.)"], candidacy.education
    assert_equal ["City Council"], candidacy.previous_offices
  end

  test "apply_enrichment falls back to person without candidacy" do
    person = Person.find_or_create_by!(name: "No Candidacy Test")

    candidate_data = { "photo_url" => "https://example.com/photo.jpg", "campaign_website" => "https://test.com" }

    fields = @service.send(:apply_enrichment, nil, person, candidate_data)

    assert_includes fields, "photo_url"
    person.reload
    assert_equal "https://example.com/photo.jpg", person.photo_url
  end

  # ── enrich_measure (single measure summary) ──

  test "enrich_measure scrapes ballotpedia_url and populates summary" do
    measure = ballot_measures(:prop_d_2024)
    measure.update_columns(plain_english_summary: nil, ballotpedia_url: "https://ballotpedia.org/SF_Prop_D")

    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).with("https://ballotpedia.org/SF_Prop_D").returns({
      content: "Prop D reduces the number of city commissions...",
      title: "Prop D - Ballotpedia",
      url: "https://ballotpedia.org/SF_Prop_D"
    })

    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_measure_summary_response)

    result = @service.enrich_measure(measure)

    assert_equal :enriched, result[:status]
    measure.reload
    assert_equal "This measure would reduce the number of city commissions from 130 to 65, streamlining local government.", measure.plain_english_summary
  end

  test "enrich_measure skips when summary already present" do
    measure = ballot_measures(:prop_a_2024)
    assert measure.plain_english_summary.present?

    result = @service.enrich_measure(measure)

    assert_equal :skipped, result[:status]
  end

  test "enrich_measure searches Exa when no ballotpedia_url" do
    measure = ballot_measures(:prop_d_2024)
    measure.update_columns(plain_english_summary: nil, ballotpedia_url: nil)

    WebSearchService.unstub(:search)
    WebSearchService.stubs(:search).with(
      "Prop D City Commission Reform ballotpedia",
      num_results: 3,
      include_content: false
    ).returns({
      results: [{ title: "Prop D - Ballotpedia", url: "https://ballotpedia.org/SF_Prop_D", content: nil }],
      query: "Prop D City Commission Reform ballotpedia",
      total: 1
    })

    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).with("https://ballotpedia.org/SF_Prop_D").returns({
      content: "Prop D reduces the number of city commissions...",
      title: "Prop D - Ballotpedia",
      url: "https://ballotpedia.org/SF_Prop_D"
    })

    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_measure_summary_response)

    result = @service.enrich_measure(measure)

    assert_equal :enriched, result[:status]
    measure.reload
    assert_equal "This measure would reduce the number of city commissions from 130 to 65, streamlining local government.", measure.plain_english_summary
    assert_equal "https://ballotpedia.org/SF_Prop_D", measure.ballotpedia_url
  end

  test "enrich_measure returns no_ballotpedia when no search results and no URL" do
    measure = ballot_measures(:prop_d_2024)
    measure.update_columns(plain_english_summary: nil, ballotpedia_url: nil)

    WebSearchService.unstub(:search)
    WebSearchService.stubs(:search).returns({ results: [], query: "test", total: 0 })

    result = @service.enrich_measure(measure)

    assert_equal :no_ballotpedia, result[:status]
  end

  test "process_url calls enrich_measures for imported measures with ballotpedia_url" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_measures)
    @service.stubs(:sleep)

    # Stub the measure page scrape
    FirecrawlService.unstub(:scrape)
    FirecrawlService.stubs(:scrape).with("https://ballotpedia.org/City_elections_in_San_Francisco").returns({
      content: sample_markdown,
      title: "City elections in San Francisco, California (2026)",
      url: "https://ballotpedia.org/City_elections_in_San_Francisco"
    })
    FirecrawlService.stubs(:scrape).with("https://ballotpedia.org/California_Prop_1_(2026)").returns({
      content: "Proposition 1 would establish public campaign financing...",
      title: "California Prop 1 - Ballotpedia",
      url: "https://ballotpedia.org/California_Prop_1_(2026)"
    })

    # First call returns election data, second returns measure summary
    chat_stub = sequence("chat_calls")
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response_with_measures).once.in_sequence(chat_stub)
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_measure_summary_response).in_sequence(chat_stub)

    @service.process_import!(@import)

    # The measure with ballotpedia_url should have been enriched
    prop1 = BallotMeasure.find_by(identifier: "Proposition 1")
    assert_equal "This measure would reduce the number of city commissions from 130 to 65, streamlining local government.", prop1.plain_english_summary
  end

  # ── derive_ocd_base_from_urls — source URL county extraction (regression tests) ──

  test "derive_ocd_base_from_urls extracts San Mateo County from source URL" do
    result = @service.send(:derive_ocd_base_from_urls, [],
      "https://ballotpedia.org/San_Mateo_County,_California,_elections,_2026")
    assert_equal "ocd-division/country:us/state:ca/county:san_mateo", result
  end

  test "derive_ocd_base_from_urls extracts Contra Costa County" do
    result = @service.send(:derive_ocd_base_from_urls, [],
      "https://ballotpedia.org/Contra_Costa_County,_California,_elections,_2026")
    assert_equal "ocd-division/country:us/state:ca/county:contra_costa", result
  end

  test "derive_ocd_base_from_urls extracts Orange County" do
    result = @service.send(:derive_ocd_base_from_urls, [],
      "https://ballotpedia.org/Orange_County,_California,_elections,_2026")
    assert_equal "ocd-division/country:us/state:ca/county:orange", result
  end

  test "derive_ocd_base_from_urls extracts Santa Clara County" do
    result = @service.send(:derive_ocd_base_from_urls, [],
      "https://ballotpedia.org/Santa_Clara_County,_California,_elections,_2026")
    assert_equal "ocd-division/country:us/state:ca/county:santa_clara", result
  end

  test "derive_ocd_base_from_urls returns county:san_francisco for SF County URL" do
    # SF is a consolidated city-county; the canonical OCD form uses county: for
    # supervisor districts (matches the OCD CSV and existing verified records).
    result = @service.send(:derive_ocd_base_from_urls, [],
      "https://ballotpedia.org/San_Francisco_County,_California")
    assert_equal "ocd-division/country:us/state:ca/county:san_francisco", result
  end

  # ── build_office_context uses OCD ID, not jurisdiction FK ──

  test "build_office_context derives jurisdiction code from OCD ID" do
    # Fixture sf_board_of_supervisors has ocd_id = place:san_francisco.
    # Context line should read "Board of Supervisors (ca_sf)" — code comes from OCD ID.
    context = @service.send(:build_office_context)
    assert_match(/Board of Supervisors \(ca_sf\)/, context)
    assert_match(/Governor \(ca\)/, context)
    # No office should appear with a plain jurisdiction name like "(california)" —
    # all codes must be OCD-derived.
    refute_match(/\(california\)/i, context)
  end

  # ── Jurisdiction code stripping from office titles (regression tests) ──

  test "import_extracted strips (ca_la) from office title" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(
      haiku_response_with_raw_jurisdiction_code("Mayor (ca_la)", "ca_la")
    )
    FirecrawlService.stubs(:scrape).returns({
      content: "Mayor race",
      title: "Los Angeles",
      url: "https://ballotpedia.org/Los_Angeles,_California"
    })

    import = BallotpediaImport.create!(user: @admin, urls: ["https://ballotpedia.org/Los_Angeles,_California"])
    @service.process_import!(import)

    race = Race.find_by(name: "Mayor")
    assert race, "Expected 'Mayor' race (stripped from 'Mayor (ca_la)')"
    refute Race.exists?(name: "Mayor (ca_la)"), "Race name should not retain raw code"
  end

  test "import_extracted strips (ca) from office title" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(
      haiku_response_with_raw_jurisdiction_code("Mayor (ca)", "ca_fresno")
    )
    FirecrawlService.stubs(:scrape).returns({
      content: "Fresno mayor",
      title: "Fresno",
      url: "https://ballotpedia.org/Fresno,_California"
    })

    import = BallotpediaImport.create!(user: @admin, urls: ["https://ballotpedia.org/Fresno,_California"])
    @service.process_import!(import)

    refute Race.exists?(name: "Mayor (ca)")
  end

  test "import_extracted strips (ca_sj) from Board of Supervisors title with district" do
    AnthropicAdapter.any_instance.stubs(:chat).returns(
      haiku_response_with_raw_jurisdiction_code("Board of Supervisors (ca_sj)", "ca_sj", district_number: 1)
    )
    FirecrawlService.stubs(:scrape).returns({
      content: "San Jose",
      title: "San Jose",
      url: "https://ballotpedia.org/San_Jose,_California"
    })

    import = BallotpediaImport.create!(user: @admin, urls: ["https://ballotpedia.org/San_Jose,_California"])
    @service.process_import!(import)

    assert Race.exists?(name: "Board of Supervisors District 1")
    refute Race.where("name LIKE ?", "%(ca_%").exists?
  end

  private

  def sample_markdown
    <<~MD
      # City elections in San Francisco, California (2026)

      ## Board of Supervisors District 2
      The following candidates are running:
      - Stephen Sherrill (Nonpartisan) - Incumbent
      - Jane Doe (Nonpartisan)
      - Bob Smith (Nonpartisan)

      ## Board of Supervisors District 4
      The following candidates are running:
      - Alice Johnson (Nonpartisan) - Incumbent
      - Charlie Brown (Nonpartisan)
    MD
  end

  def haiku_response_with_raw_jurisdiction_code(office_title, jurisdiction_code, district_number: nil)
    {
      content: "",
      tool_use: [{
        id: "toolu_strip",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => office_title,
              "jurisdiction_code" => jurisdiction_code,
              "district_number" => district_number,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Test Candidate", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 100, output_tokens: 50, latency_ms: 50 }
    }
  end

  def haiku_response_two_races
    {
      content: "",
      tool_use: [{
        id: "toolu_123",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 2,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Stephen Sherrill", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false },
                { "name" => "Jane Doe", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false },
                { "name" => "Bob Smith", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            },
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 4,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Alice Johnson", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false },
                { "name" => "Charlie Brown", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_response_with_bad_office
    {
      content: "",
      tool_use: [{
        id: "toolu_456",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 2,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Stephen Sherrill", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false }
              ]
            },
            {
              "office_title" => "Superior Court Judge",
              "jurisdiction_code" => "ca_sf",
              "district_number" => nil,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Judge Jones", "party" => "Nonpartisan", "is_incumbent" => false, "withdrew" => false }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_response_multi_election
    {
      content: "",
      tool_use: [{
        id: "toolu_789",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 2,
              "election_date" => "2026-06-02",
              "election_type" => "special",
              "candidates" => [
                { "name" => "Stephen Sherrill", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false }
              ]
            },
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 4,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Alice Johnson", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_response_with_measures
    {
      content: "",
      tool_use: [{
        id: "toolu_measures",
        name: "extract_election_data",
        input: {
          "ballot_measures" => [
            {
              "identifier" => "Proposition 1",
              "title" => "Public Campaign Financing",
              "jurisdiction_code" => "ca",
              "election_date" => "2026-11-03",
              "status" => "on_ballot",
              "measure_type" => "initiative",
              "placed_by" => "initiative",
              "official_summary" => "Allows public financing of election campaigns.",
              "ballotpedia_url" => "https://ballotpedia.org/California_Prop_1_(2026)"
            },
            {
              "identifier" => "Measure A",
              "title" => "Parks and Recreation Bond",
              "jurisdiction_code" => "ca_sf",
              "election_date" => "2026-11-03",
              "status" => "qualified",
              "measure_type" => "bond",
              "placed_by" => "supervisors",
              "official_summary" => "Authorizes bonds for park improvements.",
              "ballotpedia_url" => nil
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_response_races_and_measures
    {
      content: "",
      tool_use: [{
        id: "toolu_mixed",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 2,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Stephen Sherrill", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false }
              ]
            }
          ],
          "ballot_measures" => [
            {
              "identifier" => "Proposition 2",
              "title" => "AI Accountability Commission",
              "jurisdiction_code" => "ca",
              "election_date" => "2026-11-03",
              "status" => "on_ballot",
              "measure_type" => "initiative",
              "placed_by" => "legislature",
              "official_summary" => "Establishes a public benefit AI accountability commission.",
              "ballotpedia_url" => "https://ballotpedia.org/California_AI_Commission_(2026)"
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_response_changed_election_type
    {
      content: "",
      tool_use: [{
        id: "toolu_changed",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 2,
              "election_date" => "2026-11-03",
              "election_type" => "special",
              "candidates" => [
                { "name" => "Stephen Sherrill", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_response_measure_updated_status
    {
      content: "",
      tool_use: [{
        id: "toolu_measure_updated",
        name: "extract_election_data",
        input: {
          "ballot_measures" => [
            {
              "identifier" => "Proposition 1",
              "title" => "Public Campaign Financing",
              "jurisdiction_code" => "ca",
              "election_date" => "2026-11-03",
              "status" => "qualified",
              "measure_type" => "initiative",
              "placed_by" => "initiative",
              "official_summary" => "Allows public financing of election campaigns.",
              "ballotpedia_url" => "https://ballotpedia.org/California_Prop_1_(2026)"
            },
            {
              "identifier" => "Measure A",
              "title" => "Parks and Recreation Bond",
              "jurisdiction_code" => "ca_sf",
              "election_date" => "2026-11-03",
              "status" => "qualified",
              "measure_type" => "bond",
              "placed_by" => "supervisors",
              "official_summary" => "Authorizes bonds for park improvements.",
              "ballotpedia_url" => nil
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_response_unknown_jurisdiction_measure
    {
      content: "",
      tool_use: [{
        id: "toolu_unknown",
        name: "extract_election_data",
        input: {
          "ballot_measures" => [
            {
              "identifier" => "Proposition X",
              "title" => "Unknown Jurisdiction Measure",
              "jurisdiction_code" => "ca_oakland",
              "election_date" => "2026-11-03",
              "status" => "on_ballot",
              "measure_type" => "ordinance"
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_response_with_candidate_urls
    {
      content: "",
      tool_use: [{
        id: "toolu_enrich",
        name: "extract_election_data",
        input: {
          "races" => [
            {
              "office_title" => "Board of Supervisors",
              "jurisdiction_code" => "ca_sf",
              "district_number" => 2,
              "election_date" => "2026-11-03",
              "election_type" => "general",
              "candidates" => [
                { "name" => "Stephen Sherrill", "party" => "Nonpartisan", "is_incumbent" => true, "withdrew" => false, "ballotpedia_url" => "https://ballotpedia.org/Stephen_Sherrill" }
              ]
            }
          ]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_candidate_enrichment_response
    {
      content: "",
      tool_use: [{
        id: "toolu_cand_enrich",
        name: "extract_candidate_data",
        input: {
          "photo_url" => "https://ballotpedia.org/images/sherrill.jpg",
          "social_links" => { "twitter" => "https://twitter.com/sherrill", "facebook" => nil, "instagram" => nil, "linkedin" => nil, "youtube" => nil },
          "campaign_website" => "https://www.sherrillforsf.com",
          "education" => ["Yale University (B.A.)"],
          "previous_offices" => ["SF Planning Commissioner"]
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 500, output_tokens: 200, latency_ms: 100 }
    }
  end

  def haiku_bio_response(bio = "Stephen Sherrill is a San Francisco politician and community advocate who has served as an SF Planning Commissioner. He supports pro-development housing policies and has been endorsed by the Sierra Club. Sherrill is focused on increasing housing supply while preserving neighborhood character.")
    {
      content: "",
      tool_use: [{
        id: "toolu_rich_bio",
        name: "write_bio",
        input: { "bio" => bio }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 1000, output_tokens: 300, latency_ms: 150 }
    }
  end

  def haiku_measure_summary_response
    {
      content: "",
      tool_use: [{
        id: "toolu_measure_summary",
        name: "extract_measure_summary",
        input: {
          "plain_english_summary" => "This measure would reduce the number of city commissions from 130 to 65, streamlining local government."
        }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 300, output_tokens: 100, latency_ms: 80 }
    }
  end
end
