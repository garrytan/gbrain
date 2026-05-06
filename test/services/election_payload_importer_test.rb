require "test_helper"

class ElectionPayloadImporterTest < ActiveSupport::TestCase
  # Minimal valid payload — every test starts here, then mutates.
  def base_payload
    {
      "election" => {
        "slug" => "june-2026-ca-primary",
        "name" => "June 2026 California Primary",
        "date" => "2026-06-02"
      },
      "endorsers" => [
        {
          "slug" => "growsf",
          "name" => "GrowSF",
          "logo_url" => "https://growsf.org/logo.svg",
          "voter_guide_url" => "https://growsf.org/voter-guide/",
          "color" => "#1f6feb"
        }
      ],
      "races" => [
        {
          "slug" => "ca-governor",
          "name" => "Governor of California",
          "ocd_id" => "ocd-division/country:us/state:ca",
          "summary" => "California's first open-seat governor's race since 2018.",
          "candidacies" => [
            {
              "slug" => "matt-mahan",
              "name" => "Matt Mahan",
              "party" => "Democrat",
              "role_title" => "Mayor of San Jose",
              "bio" => "Tech-CEO-turned-mayor; cut San Jose's unsheltered homelessness.",
              "endorsements" => [
                { "endorser_slug" => "growsf", "stance" => "endorsed" }
              ]
            }
          ]
        }
      ]
    }
  end

  # === Validation: required fields ===

  test "fails loud with missing election fields" do
    p = base_payload
    p["election"].delete("name")
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert_includes err.errors, "election.name: required"
  end

  test "fails loud with missing race summary" do
    p = base_payload
    p["races"][0].delete("summary")
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert_includes err.errors, "races[0].summary: required"
  end

  test "fails loud with missing candidate role_title and bio" do
    p = base_payload
    p["races"][0]["candidacies"][0].delete("role_title")
    p["races"][0]["candidacies"][0].delete("bio")
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert_includes err.errors, "races[0].candidacies[0].role_title: required"
    assert_includes err.errors, "races[0].candidacies[0].bio: required"
  end

  test "fails loud when candidate references unknown endorser_slug" do
    p = base_payload
    p["races"][0]["candidacies"][0]["endorsements"] = [{ "endorser_slug" => "totally-not-a-real-slug-12345" }]
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("'totally-not-a-real-slug-12345' not declared in payload.endorsers[] and not found in DB") },
      "expected error mentioning unknown slug: #{err.errors.inspect}")
  end

  test "accepts endorser_slug that exists in DB without re-declaring it in payload.endorsers[]" do
    Organization.find_or_create_by!(slug: "preflight-test-org") do |o|
      o.name = "Preflight Test Org"
    end
    p = base_payload
    # Reference the DB-only org, drop it from payload.endorsers[]
    p["endorsers"] = []
    p["races"][0]["candidacies"][0]["endorsements"] = [{ "endorser_slug" => "preflight-test-org", "stance" => "endorsed" }]

    result = ElectionPayloadImporter.new(p).import!

    candidacy = Candidacy.joins(:person).find_by!(people: { slug: "matt-mahan" })
    assert_equal "preflight-test-org", candidacy.endorsements.first["org_name"].downcase.tr(" ", "-")
    assert_equal 1, result.counts[:endorsements_written]
  end

  test "fails loud on invalid ocd_id" do
    p = base_payload
    p["races"][0]["ocd_id"] = "garbage"
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("ocd_id") })
  end

  test "fails loud on duplicate race slug" do
    p = base_payload
    p["races"] << p["races"][0].deep_dup
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("duplicate 'ca-governor'") })
  end

  test "fails loud on duplicate candidate slug within race" do
    p = base_payload
    p["races"][0]["candidacies"] << p["races"][0]["candidacies"][0].deep_dup
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("duplicate 'matt-mahan'") })
  end

  test "fails loud on invalid stance" do
    p = base_payload
    p["races"][0]["candidacies"][0]["endorsements"][0]["stance"] = "neutral"
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("stance") })
  end

  # === Happy path ===

  test "creates election, organization, race, person, candidacy, endorsement from minimal payload" do
    result = ElectionPayloadImporter.new(base_payload).import!

    election = Election.find_by!(slug: "june-2026-ca-primary")
    assert_equal "June 2026 California Primary", election.name
    assert_equal Date.new(2026, 6, 2), election.date

    org = Organization.find_by!(slug: "growsf")
    assert_equal "https://growsf.org/logo.svg", org.logo_url
    assert_equal "#1f6feb", org.accent_color

    race = election.races.find_by!(slug: "ca-governor")
    assert_equal "California's first open-seat governor's race since 2018.", race.summary
    assert_equal "ocd-division/country:us/state:ca", race.ocd_id
    assert_equal "California", race.jurisdiction

    person = Person.find_by!(slug: "matt-mahan")
    assert_equal "Matt Mahan", person.name

    candidacy = race.candidacies.find_by!(person: person)
    assert_equal "Mayor of San Jose", candidacy.role_title
    assert(candidacy.bio.start_with?("Tech-CEO"))

    assert_equal 1, candidacy.endorsements.size
    assert_equal org.id, candidacy.endorsements.first["org_id"]
    assert_equal "GrowSF", candidacy.endorsements.first["org_name"]
    assert_equal "endorsed", candidacy.endorsements.first["position"]

    assert_equal 1, result.counts[:elections_created]
    assert_equal 1, result.counts[:races_created]
    assert_equal 1, result.counts[:candidacies_created]
  end

  test "is idempotent: re-running same payload makes no new rows" do
    ElectionPayloadImporter.new(base_payload).import!
    counts_before = {
      elections: Election.count, races: Race.count, people: Person.count,
      candidacies: Candidacy.count, orgs: Organization.count
    }
    result = ElectionPayloadImporter.new(base_payload).import!
    counts_after = {
      elections: Election.count, races: Race.count, people: Person.count,
      candidacies: Candidacy.count, orgs: Organization.count
    }
    assert_equal counts_before, counts_after
    assert_equal 1, result.counts[:races_updated]
    assert_equal 0, result.counts[:races_created]
  end

  test "updated bio and summary on re-run are reflected" do
    ElectionPayloadImporter.new(base_payload).import!
    p = base_payload
    p["races"][0]["summary"] = "Updated summary."
    p["races"][0]["candidacies"][0]["bio"] = "Updated bio."
    ElectionPayloadImporter.new(p).import!

    assert_equal "Updated summary.", Race.find_by!(slug: "ca-governor").summary
    assert_equal "Updated bio.", Candidacy.joins(:person).find_by!(people: { slug: "matt-mahan" }).bio
  end

  test "removing endorsement from payload removes it from jsonb" do
    ElectionPayloadImporter.new(base_payload).import!
    p = base_payload
    p["races"][0]["candidacies"][0]["endorsements"] = []
    ElectionPayloadImporter.new(p).import!

    candidacy = Candidacy.joins(:person).find_by!(people: { slug: "matt-mahan" })
    assert_empty candidacy.endorsements
  end

  test "stance co_endorsed maps to position endorsed" do
    p = base_payload
    p["races"][0]["candidacies"][0]["endorsements"][0]["stance"] = "co_endorsed"
    ElectionPayloadImporter.new(p).import!
    candidacy = Candidacy.joins(:person).find_by!(people: { slug: "matt-mahan" })
    assert_equal "endorsed", candidacy.endorsements.first["position"]
  end

  test "stance no_pick is dropped from jsonb" do
    p = base_payload
    p["races"][0]["candidacies"][0]["endorsements"][0]["stance"] = "no_pick"
    ElectionPayloadImporter.new(p).import!
    candidacy = Candidacy.joins(:person).find_by!(people: { slug: "matt-mahan" })
    assert_empty candidacy.endorsements
  end

  test "writes endorsement jsonb in shape RaceBriefingService and VoterGuideScraperService expect" do
    ElectionPayloadImporter.new(base_payload).import!
    candidacy = Candidacy.joins(:person).find_by!(people: { slug: "matt-mahan" })
    e = candidacy.endorsements.first
    assert_equal %w[org_id org_name position].sort, (e.keys & %w[org_id org_name position]).sort
    assert_kind_of Integer, e["org_id"]
  end

  test "preserves existing source_url and note on endorsement" do
    p = base_payload
    p["races"][0]["candidacies"][0]["endorsements"][0]["source_url"] = "https://growsf.org/m"
    p["races"][0]["candidacies"][0]["endorsements"][0]["note"] = "questionnaire response"
    ElectionPayloadImporter.new(p).import!
    candidacy = Candidacy.joins(:person).find_by!(people: { slug: "matt-mahan" })
    e = candidacy.endorsements.first
    assert_equal "https://growsf.org/m", e["source_url"]
    assert_equal "questionnaire response", e["note"]
  end

  # === Person handling ===

  test "reuses existing Person by slug when name matches" do
    existing = Person.create!(name: "Matt Mahan", slug: "matt-mahan", party: "Democrat")
    ElectionPayloadImporter.new(base_payload).import!
    candidacy = Candidacy.joins(:person).find_by!(people: { slug: "matt-mahan" })
    assert_equal existing.id, candidacy.person_id
    assert_equal 1, Person.where(slug: "matt-mahan").count
  end

  test "fails loud on Person slug collision with mismatched name" do
    Person.create!(name: "Matthew Mahan", slug: "matt-mahan", party: "Democrat")
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(base_payload).import! }
    assert(err.errors.any? { |e| e.include?("slug 'matt-mahan' exists with name 'Matthew Mahan'") },
      "expected slug-collision error: #{err.errors.inspect}")
  end

  test "batches multiple Person slug collisions in a single error response" do
    Person.create!(name: "Different Name 1", slug: "matt-mahan")
    Person.create!(name: "Different Name 2", slug: "xavier-becerra")

    p = base_payload
    p["races"][0]["candidacies"] << {
      "slug" => "xavier-becerra", "name" => "Xavier Becerra", "party" => "democrat",
      "role_title" => "former U.S. Health Secretary", "bio" => "Bio.", "endorsements" => []
    }

    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    matt_msg    = err.errors.find { |e| e.include?("matt-mahan") }
    xavier_msg  = err.errors.find { |e| e.include?("xavier-becerra") }
    assert matt_msg,   "expected matt-mahan collision in errors: #{err.errors.inspect}"
    assert xavier_msg, "expected xavier-becerra collision in errors: #{err.errors.inspect}"
  end

  # === Transaction rollback ===

  test "validation failure on second race rolls back first race" do
    p = base_payload
    second_race = p["races"][0].deep_dup
    second_race["slug"] = "ca-lt-governor"
    second_race["name"] = "Lieutenant Governor"
    second_race["candidacies"][0]["slug"] = "different-person"
    second_race["candidacies"][0]["name"] = "Some One"
    second_race["candidacies"][0]["endorsements"] = [{ "endorser_slug" => "ghost-org" }]
    p["races"] << second_race

    assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert_nil Election.find_by(slug: "june-2026-ca-primary")
    assert_nil Race.find_by(slug: "ca-governor")
  end

  test "validation failure on a later race's slug collision rolls back everything" do
    # validate! now catches Person slug collisions batch-style up front, so a
    # collision on a "later" race aborts before any writes (was: mid-import
    # rollback). Same end-state guarantee, different code path.
    Person.create!(name: "Different Name", slug: "second-person")
    p = base_payload
    p["races"] << {
      "slug" => "ca-lt-governor",
      "name" => "Lieutenant Governor",
      "ocd_id" => "ocd-division/country:us/state:ca",
      "summary" => "Lt gov race summary.",
      "candidacies" => [
        { "slug" => "second-person", "name" => "Mismatched Name", "party" => "democrat",
          "role_title" => "Senator", "bio" => "Bio.", "endorsements" => [] }
      ]
    }

    assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert_nil Election.find_by(slug: "june-2026-ca-primary")
  end

  # === Dry run ===

  test "dry_run produces no DB writes but returns counts" do
    counts_before = [Election.count, Race.count, Person.count, Candidacy.count, Organization.count]
    result = ElectionPayloadImporter.new(base_payload, dry_run: true).import!
    counts_after = [Election.count, Race.count, Person.count, Candidacy.count, Organization.count]
    assert_equal counts_before, counts_after
    assert result.dry_run
    assert_equal 1, result.counts[:elections_created]
  end

  test "marks imported races as verified" do
    ElectionPayloadImporter.new(base_payload).import!
    race = Race.find_by!(slug: "ca-governor")
    assert race.verified, "imported races should be verified — manually-injected data is trusted"
  end

  test "writes party to candidacy (canonical) and to person (legacy compat), normalized to lowercase" do
    ElectionPayloadImporter.new(base_payload).import!
    candidacy = Candidacy.joins(:person).find_by!(people: { slug: "matt-mahan" })
    # Payload says "Democrat" capitalized; importer normalizes to canonical Person::PARTIES form.
    assert_equal "democrat", candidacy.party
    assert_equal "democrat", candidacy.person.party
  end

  test "rejects party value not in Person::PARTIES" do
    p = base_payload
    p["races"][0]["candidacies"][0]["party"] = "Whig"
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("party: 'Whig'") }, err.errors.inspect)
  end

  test "rejects http URL on logo (https-only)" do
    p = base_payload
    p["endorsers"][0]["logo_url"] = "javascript:alert(1)"
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("logo_url") && e.include?("scheme") }, err.errors.inspect)
  end

  test "adopts existing slugless election by date and assigns slug" do
    legacy = Election.create!(name: "June 2, 2026 Election", date: Date.new(2026, 6, 2))
    assert_nil legacy.slug

    ElectionPayloadImporter.new(base_payload).import!

    legacy.reload
    assert_equal "june-2026-ca-primary", legacy.slug
    assert_equal "June 2026 California Primary", legacy.name
    assert_equal 1, Election.where(date: Date.new(2026, 6, 2)).count
  end

  # === Orgs-only payload ===

  test "orgs-only payload (no election, no races) creates organizations" do
    payload = {
      "endorsers" => [
        { "slug" => "test-org-a", "name" => "Test Org A", "logo_url" => "https://example.com/a.png", "color" => "#1f6feb" },
        { "slug" => "test-org-b", "name" => "Test Org B", "logo_url" => "https://example.com/b.png", "color" => "#16a34a" }
      ]
    }
    result = ElectionPayloadImporter.new(payload).import!

    assert_equal "Test Org A", Organization.find_by!(slug: "test-org-a").name
    assert_equal "Test Org B", Organization.find_by!(slug: "test-org-b").name
    assert_equal "https://example.com/a.png", Organization.find_by!(slug: "test-org-a").logo_url
    assert_equal "#1f6feb", Organization.find_by!(slug: "test-org-a").accent_color
    assert_equal 2, result.counts[:orgs_created]
    assert_nil result.election_slug
  end

  test "fails loud on empty payload" do
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new({}).import! }
    assert(err.errors.any? { |e| e.include?("must include at least one of") })
  end

  test "fails loud when election present but races AND ballot_measures missing" do
    p = base_payload.except("races")
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("requires at least one of `races` or `ballot_measures`") },
      err.errors.inspect)
  end

  test "fails loud when races present but election missing" do
    p = base_payload.except("election")
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("`election` is required") }, err.errors.inspect)
  end

  # === Organization upsert ===

  test "updates existing Organization fields on re-run" do
    ElectionPayloadImporter.new(base_payload).import!
    p = base_payload
    p["endorsers"][0]["logo_url"] = "https://growsf.org/new-logo.svg"
    p["endorsers"][0]["color"] = "#000000"
    ElectionPayloadImporter.new(p).import!
    org = Organization.find_by!(slug: "growsf")
    assert_equal "https://growsf.org/new-logo.svg", org.logo_url
    assert_equal "#000000", org.accent_color
  end

  # === Race jurisdiction derivation ===

  test "derives jurisdiction from ocd_id" do
    ElectionPayloadImporter.new(base_payload).import!
    race = Race.find_by!(slug: "ca-governor")
    assert_equal "California", race.jurisdiction
  end

  # === Ballot measures ===

  def base_payload_with_measure
    p = base_payload
    p["ballot_measures"] = [
      {
        "slug" => "sf-prop-b-term-limits",
        "identifier" => "Prop B",
        "title" => "Term Limits Charter Amendment",
        "ocd_id" => "ocd-division/country:us/state:ca/place:san_francisco",
        "summary" => "This measure would set lifetime term limits for the Mayor and Board of Supervisors at two four-year terms each.",
        "endorsements" => [
          { "endorser_slug" => "growsf", "position" => "no",  "source_url" => "https://growsf.org/voter-guide/2026-june-prop-b/" }
        ]
      }
    ]
    p
  end

  test "creates ballot measure from payload with summary, slug, endorsements" do
    result = ElectionPayloadImporter.new(base_payload_with_measure).import!

    measure = BallotMeasure.find_by!(slug: "sf-prop-b-term-limits")
    assert_equal "Prop B", measure.identifier
    assert_equal "Term Limits Charter Amendment", measure.title
    assert(measure.summary.start_with?("This measure would set lifetime term limits"))
    assert_equal "no", measure.endorsements.first["position"]
    assert_equal 1, result.counts[:measures_created]
    assert_equal 1, result.counts[:measure_endorsements_written]
  end

  test "ballot measure endorsements support both yes and no positions" do
    p = base_payload_with_measure
    p["ballot_measures"][0]["endorsements"] = [
      { "endorser_slug" => "growsf",   "position" => "no" },
      { "endorser_slug" => "ca-yimby", "position" => "yes" }
    ]
    ElectionPayloadImporter.new(p).import!

    measure = BallotMeasure.find_by!(slug: "sf-prop-b-term-limits")
    positions = measure.endorsements.map { |e| [e["org_name"], e["position"]] }.sort
    assert_equal [["California YIMBY", "yes"], ["GrowSF", "no"]], positions
  end

  test "rejects measure endorsement with invalid position" do
    p = base_payload_with_measure
    p["ballot_measures"][0]["endorsements"][0]["position"] = "maybe"
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("position: 'maybe'") }, err.errors.inspect)
  end

  test "rejects measure endorsement with missing position" do
    p = base_payload_with_measure
    p["ballot_measures"][0]["endorsements"][0].delete("position")
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("position: required") }, err.errors.inspect)
  end

  test "rejects measure with invalid ocd_id" do
    p = base_payload_with_measure
    p["ballot_measures"][0]["ocd_id"] = "garbage"
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("ocd_id") })
  end

  test "rejects duplicate measure slug" do
    p = base_payload_with_measure
    p["ballot_measures"] << p["ballot_measures"][0].deep_dup
    err = assert_raises(ElectionPayloadImporter::ValidationError) { ElectionPayloadImporter.new(p).import! }
    assert(err.errors.any? { |e| e.include?("duplicate 'sf-prop-b-term-limits'") })
  end

  test "measure import is idempotent" do
    ElectionPayloadImporter.new(base_payload_with_measure).import!
    counts_before = BallotMeasure.count
    ElectionPayloadImporter.new(base_payload_with_measure).import!
    assert_equal counts_before, BallotMeasure.count
  end

  test "removing endorsement from payload removes it from measure" do
    ElectionPayloadImporter.new(base_payload_with_measure).import!
    p = base_payload_with_measure
    p["ballot_measures"][0]["endorsements"] = []
    ElectionPayloadImporter.new(p).import!

    measure = BallotMeasure.find_by!(slug: "sf-prop-b-term-limits")
    assert_empty measure.endorsements
  end

  test "races with different ocd_ids derive different jurisdictions" do
    p = base_payload
    p["races"] << {
      "slug" => "sf-mayor",
      "name" => "Mayor of San Francisco",
      "ocd_id" => "ocd-division/country:us/state:ca/place:san_francisco",
      "summary" => "SF mayor race.",
      "candidacies" => [
        { "slug" => "daniel-lurie", "name" => "Daniel Lurie", "party" => "Democrat",
          "role_title" => "Mayor of SF", "bio" => "Incumbent.", "endorsements" => [] }
      ]
    }
    ElectionPayloadImporter.new(p).import!
    sf = Race.find_by!(slug: "sf-mayor")
    refute_equal "California", sf.jurisdiction
    assert sf.jurisdiction.present?
  end
end
