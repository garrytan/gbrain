class ElectionsController < ApplicationController
  allow_unauthenticated_access
  before_action :set_upcoming_election
  before_action :apply_handoff_token, only: [:index]

  rate_limit to: 5, within: 1.minute, only: :lookup_address

  def index
    return render "elections/no_upcoming" unless @election
    @races = Race.for_user_ballot(@election, current_user)
    @measures = BallotMeasure.for_user_ballot(@election, current_user)
    @all_measures = @measures
    @all_measures_count = @all_measures.count
  end

  def methodology
    # Static-ish page: voter-guide partner methodology + per-org dropdowns.
    # @election is still set so the page can link back to the active guide.
  end

  def lookup_address
    return render "elections/no_upcoming" unless @election

    result = AddressGeocodeService.geocode(params[:address])

    if result.nil?
      render turbo_stream: turbo_stream.replace("ballot-content",
        partial: "elections/address_error")
      return
    end

    # Save to user if logged in
    current_user.update_from_geocode_result(result) if authenticated?

    # Filter races by geocoded districts (pass full result for OCD ID + legacy matching)
    @races = Race.for_user_ballot(@election, result)
    @all_measures = BallotMeasure.for_user_ballot(@election, result)
    @location = result

    render turbo_stream: turbo_stream.replace("ballot-content",
      partial: "elections/ballot_content",
      locals: { races: @races, measures: @all_measures, location: @location, election: @election })
  end

  def all_races
    return render "elections/no_upcoming" unless @election
    @all_races = @election.races.includes(:office, :district, candidacies: :person).order(:name)
    @all_measures = @election.ballot_measures.by_identifier
  end

  def show_race
    @race = Race.includes(:election, :office, :district, candidacies: :person).find(params[:id])
    @election = @race.election

    # Sort active candidacies by endorsement count (most-endorsed first), then by
    # original order so ties are stable. Endorsements live in candidacy.endorsements
    # JSONB as [{org_id, ...}, ...]; count "endorsed" positions only.
    @sorted_candidacies = @race.candidacies.active.includes(:person).to_a.sort_by do |c|
      ends = c.endorsements.is_a?(Array) ? c.endorsements : []
      endorsed_count = ends.count { |e| e["position"] == "endorsed" }
      [-endorsed_count, c.id]
    end

    # Preload Organizations referenced by all endorsements in this race so the
    # candidate row partial can render logos/colors without N+1.
    org_ids = @sorted_candidacies.flat_map do |c|
      (c.endorsements.is_a?(Array) ? c.endorsements : []).filter_map { |e| e["org_id"] }
    end.uniq
    @endorser_orgs = Organization.where(id: org_ids).index_by(&:id)
  end

  private

  def set_upcoming_election
    @election = Election.upcoming.first
  end

  # If a handoff token is present (?u=...), resolve it to a User and prefill
  # @prefilled_address from the user's stored address. View reads @prefilled_address
  # to populate the lookup form (and falls back to current_user otherwise).
  # Token failure is silent — anonymous flow renders normally.
  def apply_handoff_token
    return if params[:u].blank?
    user = VoterGuideHandoff.decode(params[:u])
    return unless user&.address_1.present?

    @prefilled_address = [user.address_1, user.city, user.state].compact_blank.join(", ")
    @handoff_user = user
  end
end
