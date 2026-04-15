module DiscoveryStages
  class VoteSmartStage < Base
    def configured?
      @service = VoteSmartService.new
      @service.configured?
    end

    private

    def execute
      states.each do |state|
        log "[Stage 1] Vote Smart — #{state} #{year}"
        discover_state(state)
      end
    end

    def discover_state(state)
      elections = @service.fetch_elections(state: state, year: year)
      log "[Stage 1] Found #{elections.size} elections"

      elections.each do |vs_election|
        discover_election(vs_election, state)
      end

      measures = @service.fetch_measures(state: state, year: year)
      log "[Stage 1] Found #{measures.size} ballot measures"
      general_date = elections.first&.dig(:general_date)
      election = find_or_create_election_for_date(general_date, year)

      if election
        measures.each { |m| import_measure(election, m, state) }
      elsif measures.any?
        log "[Stage 1] Year #{year} is outside import window — skipping #{measures.size} measures"
      end

      record_discovery_source!(
        url: "https://app.votesmart-api.org/v1/elections/by-year-state?stateId=#{state}&year=#{year}",
        source_type: "vote_smart",
        metadata: { elections: elections.size, candidates: @stats[:candidates], measures: measures.size }
      )

      @stats[:status] = "ok"
      @stats[:summary] = "#{@stats[:elections]} elections, #{@stats[:candidates]} candidates, #{@stats[:measures]} measures"
    rescue VoteSmartService::VoteSmartAuthError => e
      log "[Stage 1] Auth error: #{e.message}"
      @errors << "Vote Smart auth failed: #{e.message}"
      @stats[:status] = "error"
      @stats[:summary] = "Auth failed"
    end

    def discover_election(vs_election, state)
      log "[Stage 1] Election: #{vs_election[:name]} (id=#{vs_election[:election_id]})"
      @stats[:elections] += 1

      candidates = @service.fetch_candidates_by_election(election_id: vs_election[:election_id])
      log "[Stage 1] #{candidates.size} candidates"
      return if candidates.empty?

      primary_election = find_or_create_election_for_date(vs_election[:primary_date], year) if vs_election[:primary_date]
      general_election = find_or_create_election_for_date(vs_election[:general_date], year) if vs_election[:general_date]
      primary_election ||= find_or_create_election_for_date(nil, year)

      # All target elections out of window — skip this VS election entirely.
      if primary_election.nil? && general_election.nil?
        log "[Stage 1] All dates for '#{vs_election[:name]}' are outside import window — skipping"
        return
      end

      candidates.group_by { |c| c[:office] }.each do |office_name, office_candidates|
        next if office_name.blank?

        normalized = DiscoveryNormalizer.normalize_office_title(office_name)
        office_title = normalized[:office_title] || office_name

        office_candidates.group_by { |c| c[:district] }.each do |district_name, district_candidates|
          district_number = extract_district_number(district_name) || normalized[:district_number]
          jurisdiction_code = infer_jurisdiction_code(office_title, state)

          begin
            if primary_election
              primary_race = ElectionImportService.import_race(
                election: primary_election, office_title: office_title,
                jurisdiction_code: jurisdiction_code, district_number: district_number,
                verified: false, status: "upcoming",
                data_sources: { "vote_smart" => { discovered_at: Time.current.iso8601, election_id: vs_election[:election_id] } }
              )
              @stats[:races] += 1 if primary_race.previously_new_record?

              district_candidates.each { |cd| import_candidate(primary_race, cd) }
            end

            if general_election
              general_race = ElectionImportService.import_race(
                election: general_election, office_title: office_title,
                jurisdiction_code: jurisdiction_code, district_number: district_number,
                verified: false, status: "upcoming",
                data_sources: { "vote_smart" => { discovered_at: Time.current.iso8601, election_id: vs_election[:election_id] } }
              )
              @stats[:races] += 1 if general_race.previously_new_record?
            end
          rescue => e
            log "[Stage 1] Error importing race #{office_title}: #{e.class}: #{e.message}"
            @errors << "Vote Smart: #{office_title}: #{e.message}"
          end
        end
      end
    rescue VoteSmartService::VoteSmartNotFoundError
      log "[Stage 1] No candidates for election #{vs_election[:election_id]}"
    rescue => e
      log "[Stage 1] Error with election #{vs_election[:name]}: #{e.class}: #{e.message}"
      @errors << "Vote Smart election #{vs_election[:name]}: #{e.message}"
    end

    def import_candidate(race, candidate_data)
      name = candidate_data[:name]&.strip
      return if name.blank?

      candidacy = ElectionImportService.import_candidacy(
        race: race, name: name, party: candidate_data[:party],
        vote_smart_id: candidate_data[:candidate_id],
        data_sources: { "vote_smart" => { discovered_at: Time.current.iso8601, candidate_id: candidate_data[:candidate_id] } }
      )
      @stats[:candidates] += 1 if candidacy.previously_new_record?
      @change_log << "New candidate: #{name} (#{race.name})" if candidacy.previously_new_record?
    rescue => e
      log "[Stage 1] Error importing candidate #{name}: #{e.class}: #{e.message}"
    end

    def import_measure(election, measure_data, state)
      title = measure_data[:title]
      return if title.blank?

      identifier = DiscoveryNormalizer.normalize_measure_id(title) || title

      measure = ElectionImportService.import_ballot_measure(
        election: election, identifier: identifier, title: title,
        jurisdiction_code: state.downcase, verified: false,
        data_sources: { "vote_smart" => { discovered_at: Time.current.iso8601, measure_id: measure_data[:measure_id] } }
      )
      if measure.previously_new_record?
        @stats[:measures] += 1
        @change_log << "New measure: #{identifier}"
      end
    rescue => e
      log "[Stage 1] Error importing measure #{title}: #{e.class}: #{e.message}"
      @errors << "Vote Smart measure #{title}: #{e.message}"
    end
  end
end
