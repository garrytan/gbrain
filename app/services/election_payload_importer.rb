# frozen_string_literal: true

# Imports a manually-curated voter guide payload into the election graph.
#
# The payload is produced by an external AI agent and ingested via
# `rake elections:import`. This replaces what the discovery, enrichment,
# scraper, and briefing crons used to do automatically.
#
# Pipeline:
#   payload → validate (no writes) → upsert election → upsert organizations
#   → for each race: upsert race → upsert each candidacy (find/create Person)
#                     → fully replace candidacy.endorsements jsonb
#
# All writes happen in a single transaction. Validation collects every
# error before any DB write so callers see the full list at once.
class ElectionPayloadImporter
  class ValidationError < StandardError
    attr_reader :errors
    def initialize(errors)
      @errors = Array(errors)
      super(@errors.join("\n"))
    end
  end

  REQUIRED_ELECTION = %w[slug name date].freeze
  REQUIRED_ORG      = %w[slug name].freeze
  REQUIRED_RACE     = %w[slug name ocd_id summary candidacies].freeze
  REQUIRED_CAND     = %w[slug name party role_title bio].freeze
  REQUIRED_MEASURE  = %w[slug identifier title ocd_id summary].freeze

  MEASURE_POSITIONS = %w[yes no].freeze

  # URLs that get rendered as <img src> or <a href>. Reject anything
  # other than https — a junk scheme silently breaks the chip; a
  # javascript: pseudo-scheme is harmless in modern <img src> but should
  # never make it into our DB.
  URL_FIELDS_ON_ENDORSER  = %w[logo_url voter_guide_url].freeze
  URL_FIELDS_ON_ENDORSE   = %w[source_url].freeze
  ALLOWED_URL_SCHEMES     = %w[http https].freeze

  # Maps the external "stance" vocabulary to the existing
  # candidacies.endorsements jsonb "position" field that
  # VoterGuideScraperService and RaceBriefingService both read.
  STANCE_TO_POSITION = {
    "endorsed"    => "endorsed",
    "co_endorsed" => "endorsed",
    "opposed"     => "opposed",
    "no_pick"     => nil
  }.freeze

  Result = Struct.new(:election_slug, :counts, :dry_run, keyword_init: true) do
    def to_s
      header = if election_slug
        "Import #{dry_run ? "(DRY RUN)" : "complete"} for election '#{election_slug}'"
      else
        "Import #{dry_run ? "(DRY RUN)" : "complete"} (orgs-only payload)"
      end
      lines = [header]
      counts.sort.each { |k, v| lines << "  #{k}: #{v}" }
      lines.join("\n")
    end
  end

  def initialize(payload, dry_run: false)
    @payload = payload.deep_stringify_keys
    @dry_run = dry_run
    @counts = Hash.new(0)
  end

  def import!
    validate!

    ActiveRecord::Base.transaction do
      election = @payload["election"] ? upsert_election! : nil
      orgs_by_slug = upsert_organizations!
      (@payload["races"] || []).each do |race_data|
        race = upsert_race!(election, race_data)
        race_data["candidacies"].each do |cand_data|
          candidacy = upsert_candidacy!(race, cand_data)
          replace_endorsements!(candidacy, cand_data["endorsements"] || [], orgs_by_slug)
        end
      end
      (@payload["ballot_measures"] || []).each do |measure_data|
        measure = upsert_ballot_measure!(election, measure_data)
        replace_measure_endorsements!(measure, measure_data["endorsements"] || [], orgs_by_slug)
      end
      raise ActiveRecord::Rollback if @dry_run
    end

    Result.new(election_slug: @payload.dig("election", "slug"), counts: @counts, dry_run: @dry_run)
  end

  private

  def validate!
    errors = []

    # `election` and `races` are required together (can't have races without an
    # election to attach them to) but the whole block can be omitted for an
    # orgs-only payload like db/seeds/elections/endorsers.json.
    has_election = @payload["election"].present?
    has_races    = @payload["races"].present?
    has_measures = @payload["ballot_measures"].present?
    has_orgs     = @payload["endorsers"].present?

    if !has_election && !has_orgs && !has_races && !has_measures
      errors << "payload: must include at least one of `election` (with races and/or ballot_measures) or `endorsers`"
    end
    if (has_races || has_measures) && !has_election
      errors << "payload: `election` is required when `races` or `ballot_measures` are present"
    end
    if has_election && !has_races && !has_measures
      errors << "payload: `election` requires at least one of `races` or `ballot_measures`"
    end

    errors.concat(missing_fields("election", @payload["election"], REQUIRED_ELECTION)) if has_election

    declared_org_slugs = (@payload["endorsers"] || []).filter_map { |o| o["slug"] }.to_set
    (@payload["endorsers"] || []).each_with_index do |o, i|
      errors.concat(missing_fields("endorsers[#{i}]", o, REQUIRED_ORG))
      URL_FIELDS_ON_ENDORSER.each do |field|
        errors.concat(invalid_url_for("endorsers[#{i}].#{field}", o[field]))
      end
    end

    # Endorser slugs are valid if declared in this payload OR already seeded in
    # the DB (most common case). Pre-resolve so we can fail loud with a useful
    # message at validate! time instead of at fetch() time.
    races            = @payload["races"] || []
    measures         = @payload["ballot_measures"] || []
    referenced_slugs = races.flat_map { |r|
      (r["candidacies"] || []).flat_map { |c|
        (c["endorsements"] || []).filter_map { |e| e["endorser_slug"].presence }
      }
    } + measures.flat_map { |m|
      (m["endorsements"] || []).filter_map { |e| e["endorser_slug"].presence }
    }
    referenced_slugs = referenced_slugs.uniq
    db_org_slugs = referenced_slugs.any? ?
      Organization.where(slug: referenced_slugs).pluck(:slug).to_set :
      Set.new
    @known_org_slugs = declared_org_slugs | db_org_slugs

    seen_race_slugs = Set.new
    races.each_with_index do |r, i|
      errors.concat(missing_fields("races[#{i}]", r, REQUIRED_RACE))
      slug = r["slug"]
      if slug
        errors << "races[#{i}].slug: duplicate '#{slug}'" if seen_race_slugs.include?(slug)
        seen_race_slugs << slug
      end
      ocd = r["ocd_id"]
      if ocd && !ocd.start_with?("ocd-division/country:us")
        errors << "races[#{i}].ocd_id: must start with 'ocd-division/country:us' (got '#{ocd}')"
      end

      cands = r["candidacies"] || []
      seen_cand_slugs = Set.new
      cands.each_with_index do |c, j|
        prefix = "races[#{i}].candidacies[#{j}]"
        errors.concat(missing_fields(prefix, c, REQUIRED_CAND))
        if c["slug"]
          errors << "#{prefix}.slug: duplicate '#{c["slug"]}'" if seen_cand_slugs.include?(c["slug"])
          seen_cand_slugs << c["slug"]
        end
        if c["party"].present? && !Person::PARTIES.include?(c["party"].to_s.downcase)
          errors << "#{prefix}.party: '#{c["party"]}' (must be one of #{Person::PARTIES.join(", ")} — case-insensitive)"
        end
        (c["endorsements"] || []).each_with_index do |e, k|
          eprefix = "#{prefix}.endorsements[#{k}]"
          eslug = e["endorser_slug"]
          if eslug.blank?
            errors << "#{eprefix}.endorser_slug: required"
          elsif !@known_org_slugs.include?(eslug)
            errors << "#{eprefix}.endorser_slug: '#{eslug}' not declared in payload.endorsers[] and not found in DB"
          end
          stance = e["stance"] || "endorsed"
          unless STANCE_TO_POSITION.key?(stance)
            errors << "#{eprefix}.stance: '#{stance}' (must be one of #{STANCE_TO_POSITION.keys.join(", ")})"
          end
          URL_FIELDS_ON_ENDORSE.each do |field|
            errors.concat(invalid_url_for("#{eprefix}.#{field}", e[field]))
          end
        end
      end
    end

    seen_measure_slugs = Set.new
    measures.each_with_index do |m, i|
      prefix = "ballot_measures[#{i}]"
      errors.concat(missing_fields(prefix, m, REQUIRED_MEASURE))
      if !has_election
        errors << "#{prefix}: ballot_measures require an `election` block in the payload"
      end
      slug = m["slug"]
      if slug
        errors << "#{prefix}.slug: duplicate '#{slug}'" if seen_measure_slugs.include?(slug)
        seen_measure_slugs << slug
      end
      ocd = m["ocd_id"]
      if ocd && !ocd.start_with?("ocd-division/country:us")
        errors << "#{prefix}.ocd_id: must start with 'ocd-division/country:us' (got '#{ocd}')"
      end
      (m["endorsements"] || []).each_with_index do |e, k|
        eprefix = "#{prefix}.endorsements[#{k}]"
        eslug = e["endorser_slug"]
        if eslug.blank?
          errors << "#{eprefix}.endorser_slug: required"
        elsif !@known_org_slugs.include?(eslug)
          errors << "#{eprefix}.endorser_slug: '#{eslug}' not declared in payload.endorsers[] and not found in DB"
        end
        position = e["position"]
        if position.blank?
          errors << "#{eprefix}.position: required (must be 'yes' or 'no')"
        elsif !MEASURE_POSITIONS.include?(position.to_s.downcase)
          errors << "#{eprefix}.position: '#{position}' (must be one of #{MEASURE_POSITIONS.join(", ")})"
        end
        URL_FIELDS_ON_ENDORSE.each do |field|
          errors.concat(invalid_url_for("#{eprefix}.#{field}", e[field]))
        end
      end
    end

    # Person slug collisions: batch the check so admins see all conflicts at
    # once instead of one-per-rerun.
    cand_slugs = races.flat_map { |r| (r["candidacies"] || []).filter_map { |c| c["slug"] } }.uniq
    if cand_slugs.any?
      existing = Person.where(slug: cand_slugs).pluck(:slug, :name).to_h
      races.each_with_index do |r, i|
        (r["candidacies"] || []).each_with_index do |c, j|
          existing_name = existing[c["slug"]]
          if existing_name && c["name"].present? && existing_name != c["name"]
            errors << "races[#{i}].candidacies[#{j}]: slug '#{c["slug"]}' exists with name '#{existing_name}'; payload says '#{c["name"]}' — refusing to merge"
          end
        end
      end
    end

    raise ValidationError, errors if errors.any?
  end

  # Returns an array of error strings (possibly empty). nil/blank URLs are
  # accepted (the field is optional). Accepts http(s) URLs and root-relative
  # paths like "/partners/foo.png" that resolve to a self-hosted asset.
  def invalid_url_for(prefix, url)
    return [] if url.blank?
    return [] if url.to_s.start_with?("/")
    parsed = URI.parse(url.to_s)
    return [] if ALLOWED_URL_SCHEMES.include?(parsed.scheme)
    ["#{prefix}: '#{url}' must use http(s) scheme or be a root-relative path (got '#{parsed.scheme}')"]
  rescue URI::InvalidURIError => e
    ["#{prefix}: '#{url}' is not a valid URL (#{e.message})"]
  end

  def missing_fields(prefix, hash, keys)
    return ["#{prefix}: required"] if hash.blank?
    keys.reject { |k| hash[k].present? }.map { |k| "#{prefix}.#{k}: required" }
  end

  def upsert_election!
    data = @payload["election"]
    # Look up by slug first; fall back to date so we adopt elections created by
    # the (now-disabled) discovery pipeline before slugs existed.
    election = Election.find_by(slug: data["slug"]) || Election.find_by(date: data["date"])
    election ||= Election.new
    election.assign_attributes(slug: data["slug"], name: data["name"], date: data["date"])
    @counts[election.new_record? ? :elections_created : :elections_updated] += 1
    election.save!
    election
  end

  def upsert_organizations!
    by_slug = {}
    (@payload["endorsers"] || []).each do |data|
      org = Organization.find_or_initialize_by(slug: data["slug"])
      org.assign_attributes(
        name:         data["name"],
        logo_url:     data["logo_url"],
        accent_color: data["color"],
        website_url:  data["voter_guide_url"] || org.website_url
      )
      @counts[org.new_record? ? :orgs_created : :orgs_updated] += 1
      org.save!
      by_slug[data["slug"]] = org
    end

    # Hydrate orgs that are referenced by endorsement entries but not declared
    # in the payload (already seeded in DB). validate! has confirmed they
    # exist; here we just load them so replace_endorsements! can resolve
    # endorser_slug → org without an extra query per endorsement.
    missing_slugs = (@known_org_slugs || Set.new) - by_slug.keys
    Organization.where(slug: missing_slugs.to_a).each { |o| by_slug[o.slug] = o } if missing_slugs.any?

    by_slug
  end

  def upsert_race!(election, data)
    jurisdiction = OcdIdBuilder.jurisdiction_name_from_ocd_id(data["ocd_id"])
    if jurisdiction.blank?
      raise ValidationError, ["races[#{data["slug"]}].ocd_id: cannot derive jurisdiction from '#{data["ocd_id"]}'"]
    end
    race = election.races.find_or_initialize_by(slug: data["slug"])
    race.assign_attributes(
      name:         data["name"],
      summary:      data["summary"],
      ocd_id:       data["ocd_id"],
      jurisdiction: jurisdiction,
      race_type:    data["race_type"] || race.race_type || "primary",
      status:       race.status || "upcoming",
      verified:     true
    )
    @counts[race.new_record? ? :races_created : :races_updated] += 1
    race.save!
    race
  end

  def upsert_candidacy!(race, data)
    person = upsert_person!(data)
    candidacy = race.candidacies.find_or_initialize_by(person_id: person.id)
    candidacy.assign_attributes(
      role_title: data["role_title"],
      bio:        data["bio"],
      party:      normalize_party(data["party"])
    )
    @counts[candidacy.new_record? ? :candidacies_created : :candidacies_updated] += 1
    candidacy.save!
    candidacy
  end

  def upsert_person!(data)
    # Slug collisions with mismatched names are caught batch-style in validate!.
    person = Person.find_by(slug: data["slug"]) || Person.new(slug: data["slug"])
    person.assign_attributes(name: data["name"], party: normalize_party(data["party"]))
    @counts[person.new_record? ? :people_created : :people_updated] += 1
    person.save!
    person
  end

  # Stores party in canonical lowercase (matches Person::PARTIES).
  def normalize_party(value)
    value.present? ? value.to_s.downcase : value
  end

  def replace_endorsements!(candidacy, endorsements_data, orgs_by_slug)
    new_endorsements = endorsements_data.filter_map do |e|
      stance = e["stance"] || "endorsed"
      position = STANCE_TO_POSITION[stance]
      next nil if position.nil?

      org = orgs_by_slug.fetch(e["endorser_slug"])
      {
        "org_id"     => org.id,
        "org_name"   => org.name,
        "position"   => position,
        "source_url" => e["source_url"],
        "note"       => e["note"]
      }.compact
    end
    candidacy.update!(endorsements: new_endorsements)
    @counts[:endorsements_written] += new_endorsements.size
  end

  def upsert_ballot_measure!(election, data)
    jurisdiction = OcdIdBuilder.jurisdiction_name_from_ocd_id(data["ocd_id"])
    if jurisdiction.blank?
      raise ValidationError, ["ballot_measures[#{data["slug"]}].ocd_id: cannot derive jurisdiction from '#{data["ocd_id"]}'"]
    end
    measure = election.ballot_measures.find_or_initialize_by(slug: data["slug"])
    measure.assign_attributes(
      identifier: data["identifier"],
      title:      data["title"],
      summary:    data["summary"],
      ocd_id:     data["ocd_id"],
      status:     measure.status || "on_ballot",
      verified:   true
    )
    @counts[measure.new_record? ? :measures_created : :measures_updated] += 1
    measure.save!
    measure
  end

  def replace_measure_endorsements!(measure, endorsements_data, orgs_by_slug)
    new_endorsements = endorsements_data.filter_map do |e|
      position = e["position"].to_s.downcase
      next nil unless MEASURE_POSITIONS.include?(position)

      org = orgs_by_slug.fetch(e["endorser_slug"])
      {
        "org_id"     => org.id,
        "org_name"   => org.name,
        "position"   => position,
        "source_url" => e["source_url"],
        "note"       => e["note"]
      }.compact
    end
    measure.update!(endorsements: new_endorsements)
    @counts[:measure_endorsements_written] += new_endorsements.size
  end
end
