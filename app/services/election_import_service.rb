class ElectionImportService
  class << self
    # Create or find an election by date only — one election per date.
    # Race-level type distinctions (special, primary) live on the Race.
    # jurisdiction_code is accepted for caller convenience but not stored on election.
    #
    # Year window: only current year and next year are allowed. Without this filter,
    # the discovery pipeline was creating Election records from historical Ballotpedia
    # pages (2008-2025) and premature future entries (2028+). Returns nil on rejection;
    # callers must handle nil (BallotpediaScraperService.import_extracted already does).
    def import_election(jurisdiction_code:, year:, month:, day:, name:, type: "general")
      current = Date.current.year
      if year < current || year > current + 1
        Rails.logger.info("[ElectionImportService] Skipping out-of-window election: #{year}-#{month}-#{day}")
        return nil
      end

      election = Election.find_or_create_by!(
        date: Date.new(year, month, day)
      ) do |e|
        e.name = name
      end

      Rails.logger.info("[ElectionImportService] Created/found election: #{election.name}")
      election
    end

    # Import a race for an office.
    # verified: false for auto-discovery, true for manual admin imports (backward compat).
    # data_sources: hash merged into race.data_sources for provenance tracking.
    def import_race(election:, office_title:, jurisdiction_code: nil, jurisdiction_name: nil, ocd_id_base: nil, district_number: nil, district_type: nil, status: "completed", ballotpedia_url: nil, verified: true, data_sources: {})
      # Derive jurisdiction_code from ocd_id_base if not provided directly
      jurisdiction_code ||= ocd_id_base ? OcdIdBuilder.code_from_ocd_base(ocd_id_base) : nil
      jurisdiction_code ||= "ca_sf"
      # Compute the OCD base for the jurisdiction (used for Office.ocd_id)
      jurisdiction_ocd_base = ocd_id_base || OcdIdBuilder.jurisdiction_base(jurisdiction_code)

      office = find_or_create_office!(office_title, district_type: district_type, ocd_id: jurisdiction_ocd_base)

      district = nil
      if district_number.present?
        dt = district_type || office.district_type || infer_district_type(office_title)
        district = District.find_by(ocd_id: jurisdiction_ocd_base, district_type: dt, number: district_number)
      end

      # Include district_number in lookup when present, so D2 and D4
      # don't collapse into one race when no District FK record exists.
      find_attrs = { election: election, office: office, district: district }
      find_attrs[:district_number] = district_number if district_number.present?

      resolved_district_type = district_type || office.district_type || (district ? district.district_type : nil) || infer_district_type(office_title)

      # Prefer OCD base path (unambiguous) over jurisdiction code (lossy)
      ocd_id = if ocd_id_base.present?
        OcdIdBuilder.for_race_with_base(
          ocd_id_base: ocd_id_base,
          district_type: resolved_district_type,
          district_number: district_number
        )
      else
        OcdIdBuilder.for_race(
          jurisdiction_code: jurisdiction_code,
          district_type: resolved_district_type,
          district_number: district_number
        )
      end

      # Derive display name from OCD ID (authoritative). Fall back to the jurisdiction_ocd_base
      # if the race itself has no OCD ID (e.g., DCCC races).
      jurisdiction_display = ocd_id ? OcdIdBuilder.jurisdiction_name_from_ocd_id(ocd_id) : nil
      jurisdiction_display ||= OcdIdBuilder.jurisdiction_name_from_ocd_id(jurisdiction_ocd_base) if jurisdiction_ocd_base
      if jurisdiction_display.nil?
        Rails.logger.warn("[ElectionImportService] jurisdiction_display fell through to Unknown: " \
                          "ocd_id=#{ocd_id.inspect} ocd_id_base=#{jurisdiction_ocd_base.inspect}")
        jurisdiction_display = "Unknown"
      end

      race = Race.find_or_create_by!(find_attrs) do |r|
        # Avoid "District N District N" (and the Division/Ward/Area/Trustee variants)
        # when office_title already contains the same district number via any of these
        # positional words. \b on both sides prevents false match of "2" inside "12".
        district_word = /\b(?:district|division|ward|area|zone|seat|trustee\s+area)\s+#{district_number}\b/i
        r.name = if district_number.present? && !office_title.match?(district_word)
          "#{office_title} District #{district_number}"
        else
          office_title
        end
        r.jurisdiction = jurisdiction_display
        r.district_type = resolved_district_type
        r.district_number = district_number
        r.status = status
        r.verified = verified
        r.ballotpedia_url = ballotpedia_url
        r.data_sources = data_sources
        r.ocd_id = ocd_id
      end

      # Backfill blank fields + merge data_sources on re-import
      if !race.previously_new_record?
        source_name = data_sources.keys.first || "import"
        race.enrich_from(source_name, ocd_id: ocd_id, ballotpedia_url: ballotpedia_url, source_meta: data_sources[source_name] || {})
      end

      # Derive jurisdiction from OCD ID (authoritative) when the current value
      # is blank or a known-bad default. Don't overwrite admin-corrected values.
      overwritable = ["United States", "San Francisco", "City and County of San Francisco", "California"]
      if race.ocd_id.present? && (race.jurisdiction.blank? || overwritable.include?(race.jurisdiction))
        derived = OcdIdBuilder.jurisdiction_name_from_ocd_id(race.ocd_id)
        if derived && derived != race.jurisdiction
          race.update_column(:jurisdiction, derived)
        end
      end

      Rails.logger.info("[ElectionImportService] Created/found race: #{race.name}")
      race
    end

    # Import a person and their candidacy.
    # data_sources: hash merged into person.data_sources for provenance tracking.
    def import_candidacy(race:, name:, party: "Democrat", incumbent: false, withdrew: false, votes: nil, pct: nil, campaign_website: nil, positions: {}, ballotpedia_url: nil, vote_smart_id: nil, data_sources: {})
      person = begin
        attempts ||= 0
        Person.find_or_create_by!(name: name) do |p|
          p.party = party
          p.ballotpedia_url = ballotpedia_url
          p.vote_smart_id = vote_smart_id
          p.data_sources = data_sources
        end
      rescue ActiveRecord::RecordNotUnique
        raise if (attempts += 1) > 3
        retry
      end

      # Backfill blank fields + merge data_sources on re-import
      if !person.previously_new_record?
        source_name = data_sources.keys.first || "import"
        person.enrich_from(source_name, ballotpedia_url: ballotpedia_url, vote_smart_id: vote_smart_id, source_meta: data_sources[source_name] || {})
      end

      candidacy = Candidacy.find_or_create_by!(race: race, person: person) do |c|
        c.is_incumbent = incumbent
      end

      # Update votes/results if provided
      candidacy.update!(
        final_votes: votes,
        final_pct: pct,
        campaign_website: campaign_website,
        policy_positions: positions
      ) if votes.present?

      Rails.logger.info("[ElectionImportService] Added candidate: #{person.name}")
      candidacy
    end

    # Set the winner of a race
    def set_winner(race:, winner_name:)
      person = Person.find_by!(name: winner_name)
      candidacy = Candidacy.find_by!(race: race, person: person)

      race.update!(
        status: "certified",
        results: { "winner_id" => candidacy.id }
      )

      Rails.logger.info("[ElectionImportService] Winner set: #{winner_name}")
      candidacy
    end

    # Import a ballot measure.
    # verified: false for auto-discovery, true for manual admin imports.
    # data_sources: hash merged into measure.data_sources for provenance tracking.
    def import_ballot_measure(election:, identifier:, title:, jurisdiction_code: nil, summary: nil, result: nil, yes_votes: nil, no_votes: nil, yes_pct: nil, no_pct: nil, measure_type: nil, placed_by: nil, status: nil, ballotpedia_url: nil, scope_key: nil, scope_value: nil, verified: true, data_sources: {})
      jcode = jurisdiction_code || "ca_sf"
      ocd_id = OcdIdBuilder.for_ballot_measure(jurisdiction_code: jcode)

      measure = BallotMeasure.find_or_create_by!(
        election: election,
        identifier: identifier
      ) do |m|
        m.title = title
        m.verified = verified
        m.data_sources = data_sources
        m.ocd_id = ocd_id
      end

      updates = {
        official_summary: summary,
        result: result,
        yes_votes: yes_votes,
        no_votes: no_votes,
        yes_pct: yes_pct,
        no_pct: no_pct,
        measure_type: measure_type,
        placed_by: placed_by,
        status: status,
        ballotpedia_url: ballotpedia_url,
        scope_key: scope_key,
        scope_value: scope_value
      }.compact

      # Backfill ocd_id on re-import if not already set
      updates[:ocd_id] = ocd_id if ocd_id.present? && measure.ocd_id.blank?

      if data_sources.present?
        updates[:data_sources] = measure.data_sources.merge(data_sources)
      end

      log_changes(measure, updates) if measure.persisted? && !measure.previously_new_record?
      measure.update!(updates)

      Rails.logger.info("[ElectionImportService] Added ballot measure: #{identifier} - #{title}")
      measure
    end

    # Create incumbent record
    def import_incumbent(person_name:, office_title:, jurisdiction_code:, district_number: nil, term_start:, term_end:, status: "active", appointed: false)
      ocd_base = OcdIdBuilder.jurisdiction_base(jurisdiction_code)
      person = Person.find_or_create_by!(name: person_name)
      office = Office.find_by!(title: office_title, ocd_id: ocd_base)

      district = nil
      if district_number.present?
        dt = office.district_type || infer_district_type(office_title)
        district = District.find_by(ocd_id: ocd_base, district_type: dt, number: district_number)
      end

      incumbent = Incumbent.find_or_create_by!(
        office: office,
        person: person,
        district: district,
        term_start: term_start
      ) do |i|
        i.term_end = term_end
        i.status = status
        i.appointed = appointed
      end

      Rails.logger.info("[ElectionImportService] Created incumbent: #{person_name} - #{office_title}")
      incumbent
    end

    # Migrate from old Candidate model to Person + Candidacy
    def migrate_legacy_candidates
      return unless defined?(Candidate) && Candidate.table_exists?

      Candidate.find_each do |c|
        person = Person.find_or_create_by!(name: c.name) do |p|
          p.party = c.party
          p.bio = c.bio_summary
          p.website = c.campaign_url
        end

        Candidacy.find_or_create_by!(race: c.race, person: person) do |cand|
          cand.campaign_website = c.campaign_url
          cand.policy_positions = c.positions || {}
        end

        Rails.logger.info("[ElectionImportService] Migrated: #{c.name}")
      end

      Rails.logger.info("[ElectionImportService] Legacy candidate migration complete")
    end

    # Primary lookup is by (title, ocd_id) — the unique index backs this. Falls back to
    # fuzzy match scoped by OCD base. Jurisdiction FK is only written for the NOT NULL
    # constraint on offices.jurisdiction_id; it is never used for display or dedup.
    #
    # Public so Admin::RacesController can call it without reaching into private methods.
    def find_or_create_office!(title, district_type: nil, ocd_id: nil)
      raise ArgumentError, "find_or_create_office! requires ocd_id" if ocd_id.blank?

      # First: exact match by (title, ocd_id) — unique index
      existing = Office.find_by(title: title, ocd_id: ocd_id)
      return existing if existing

      # Second: fuzzy match among offices sharing the same OCD base
      fuzzy_match = find_fuzzy_office_match(title, ocd_id)
      if fuzzy_match
        Rails.logger.info("[ElectionImportService] Fuzzy office match: '#{title}' → '#{fuzzy_match.title}'")
        fuzzy_match.update_column(:ocd_id, ocd_id) if ocd_id && fuzzy_match.ocd_id.blank?
        return fuzzy_match
      end

      # Third: auto-create. Still need to write jurisdiction_id for the NOT NULL constraint;
      # derive it from the OCD base via find_or_create_jurisdiction_for_compat!. This is
      # compatibility-only — no reader uses the FK for display or dedup anymore.
      inferred_dt = district_type || infer_district_type(title)
      needs_classification = (inferred_dt == "citywide" && title.match?(/district|ward|seat/i))
      jurisdiction_code = OcdIdBuilder.code_from_ocd_base(ocd_id) || "ca_sf"
      jurisdiction_for_fk = find_or_create_jurisdiction_for_compat!(jurisdiction_code)

      begin
        attempts ||= 0
        Office.find_or_create_by!(title: title, ocd_id: ocd_id) do |o|
          o.jurisdiction = jurisdiction_for_fk
          o.level = infer_office_level(jurisdiction_code)
          o.district_type = inferred_dt
          o.needs_classification = needs_classification
        end
      rescue ActiveRecord::RecordNotUnique
        raise if (attempts += 1) > 3
        retry
      end
    end

    private

    # Jurisdiction name derivation delegated to OcdIdBuilder.jurisdiction_name_from_ocd_id.
    # This method is compat-only: writes Jurisdiction records to satisfy the
    # offices.jurisdiction_id NOT NULL constraint. Nothing READS Jurisdiction data
    # for display or dedup anymore — OCD ID is authoritative.
    def find_or_create_jurisdiction_for_compat!(code, name = nil)
      raise ArgumentError, "Invalid jurisdiction code: #{code}" unless code.match?(/\A[a-z0-9_]+\z/)

      Jurisdiction.find_or_create_by!(code: code) do |j|
        # Expand short slugs via OcdIdBuilder before titleizing.
        # "ca_sj" → "sj" → "san_jose" → "San Jose" (not "Sj").
        slug = code.sub("ca_", "")
        expanded = OcdIdBuilder::SLUG_EXPANSIONS[slug] || slug
        j.name = name || expanded.gsub("_", " ").titleize
        j.jurisdiction_type = infer_jurisdiction_type(code)
        j.parent = Jurisdiction.find_by(code: "ca") if code.start_with?("ca_") && code != "ca"
      end
    end

    def find_fuzzy_office_match(title, ocd_id)
      return nil if ocd_id.blank?
      normalized = normalize_title(title)

      # Strip any district suffix so we match by OCD base (e.g. place:san_francisco)
      base = ocd_id.sub(%r{/(council_district|sldl|sldu|cd|district|school_district):\w+\z}, "")
      candidates = Office.where(ocd_id: base)

      # Fast path: exact normalized match
      exact = candidates.find_by(
        "LOWER(REGEXP_REPLACE(REGEXP_REPLACE(title, '\\m(san francisco|sf|city of|county of|state of|california|ca)\\M', '', 'gi'), '\\s+', ' ', 'g')) = ?",
        normalized
      )
      return exact if exact

      # Slow path: substring fuzzy match
      candidates.find_each do |office|
        existing_normalized = normalize_title(office.title)
        return office if normalized.include?(existing_normalized) && existing_normalized.length > 10
        return office if existing_normalized.include?(normalized) && normalized.length > 10
      end
      nil
    end

    def normalize_title(title)
      title.downcase
        .gsub(/\b(san francisco|sf|city of|county of|state of|california|ca)\b/i, "")
        .gsub(/\s+/, " ")
        .strip
    end

    def infer_district_type(office_title)
      case office_title
      when /Board of Supervisors|Supervisor/i
        "supervisor"
      when /State Assembly/i
        "assembly"
      when /State Senate/i
        "senate"
      when /U\.S\. House|Congress/i
        "congressional"
      when /BART/i
        "bart"
      else
        "citywide"
      end
    end

    def infer_jurisdiction_type(code)
      case code
      when "us" then "federal"
      when /\A[a-z]{2}\z/ then "state"
      when /_county$/ then "county"
      else "municipal"
      end
    end

    def infer_office_level(jurisdiction_code)
      case jurisdiction_code
      when "us" then "federal"
      when /\A[a-z]{2}\z/ then "state"
      else "municipal"
      end
    end

    def log_changes(record, updates)
      updates.each do |field, new_value|
        next if field == :data_sources
        old_value = record.send(field)
        next if old_value == new_value || old_value.blank?
        Rails.logger.info("[ElectionImportService] #{record.class.name} #{record.try(:name) || record.try(:identifier) || record.id} updated: #{field} changed from '#{old_value}' to '#{new_value}'")
      end
    end
  end
end
