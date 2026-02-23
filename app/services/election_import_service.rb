class ElectionImportService
  class << self
    # Create or find an election by date only — one election per date.
    # Race-level type distinctions (special, primary) live on the Race.
    # jurisdiction_code is accepted for caller convenience but not stored on election.
    def import_election(jurisdiction_code:, year:, month:, day:, name:, type: "general")
      election = Election.find_or_create_by!(
        date: Date.new(year, month, day)
      ) do |e|
        e.name = name
      end

      Rails.logger.info("[ElectionImportService] Created/found election: #{election.name}")
      election
    end

    # Import a race for an office
    def import_race(election:, office_title:, jurisdiction_code: nil, district_number: nil, district_type: nil, status: "completed", ballotpedia_url: nil)
      jurisdiction_code ||= "ca_sf"
      jurisdiction = Jurisdiction.find_by!(code: jurisdiction_code)

      office = Office.find_by!(title: office_title, jurisdiction: jurisdiction)
      district = nil

      if district_number.present?
        # Determine district type based on office
        dt = district_type || infer_district_type(office_title)
        district = District.find_by(jurisdiction: jurisdiction, district_type: dt, number: district_number)
      end

      # Include district_number in lookup when present, so D2 and D4
      # don't collapse into one race when no District FK record exists.
      find_attrs = { election: election, office: office, district: district }
      find_attrs[:district_number] = district_number if district_number.present?

      resolved_district_type = district_type || (district ? district.district_type : nil) || infer_district_type(office_title)

      race = Race.find_or_create_by!(find_attrs) do |r|
        r.name = district_number.present? ? "#{office_title} District #{district_number}" : office_title
        r.jurisdiction = jurisdiction.name
        r.district_type = resolved_district_type
        r.district_number = district_number
        r.status = status
        r.ballotpedia_url = ballotpedia_url if r.respond_to?(:ballotpedia_url=)
      end

      if ballotpedia_url.present? && race.respond_to?(:ballotpedia_url) && race.ballotpedia_url.blank?
        race.update!(ballotpedia_url: ballotpedia_url)
      end

      Rails.logger.info("[ElectionImportService] Created/found race: #{race.name}")
      race
    end

    # Import a person and their candidacy
    def import_candidacy(race:, name:, party: "Democrat", incumbent: false, withdrew: false, votes: nil, pct: nil, campaign_website: nil, positions: {}, ballotpedia_url: nil)
      person = Person.find_or_create_by!(name: name) do |p|
        p.party = party
        p.ballotpedia_url = ballotpedia_url if p.respond_to?(:ballotpedia_url=)
      end

      if ballotpedia_url.present? && person.respond_to?(:ballotpedia_url) && person.ballotpedia_url.blank?
        person.update!(ballotpedia_url: ballotpedia_url)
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

    # Import a ballot measure
    def import_ballot_measure(election:, identifier:, title:, jurisdiction_code: nil, summary: nil, result: nil, yes_votes: nil, no_votes: nil, yes_pct: nil, no_pct: nil, measure_type: nil, placed_by: nil, status: nil, ballotpedia_url: nil, scope_key: nil, scope_value: nil)
      measure = BallotMeasure.find_or_create_by!(
        election: election,
        identifier: identifier
      ) do |m|
        m.title = title
        m.jurisdiction = Jurisdiction.find_by(code: jurisdiction_code || "ca_sf")
      end

      measure.update!(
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
      )

      Rails.logger.info("[ElectionImportService] Added ballot measure: #{identifier} - #{title}")
      measure
    end

    # Create incumbent record
    def import_incumbent(person_name:, office_title:, jurisdiction_code:, district_number: nil, term_start:, term_end:, status: "active", appointed: false)
      jurisdiction = Jurisdiction.find_by!(code: jurisdiction_code)
      person = Person.find_or_create_by!(name: person_name)
      office = Office.find_by!(title: office_title, jurisdiction: jurisdiction)

      district = nil
      if district_number.present?
        dt = infer_district_type(office_title)
        district = District.find_by(jurisdiction: jurisdiction, district_type: dt, number: district_number)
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

    private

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
  end
end
