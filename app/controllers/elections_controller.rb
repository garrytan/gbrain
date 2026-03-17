class ElectionsController < ApplicationController
  allow_unauthenticated_access
  before_action :set_upcoming_election

  rate_limit to: 5, within: 1.minute, only: :lookup_address

  def index
    return render "elections/no_upcoming" unless @election
    @races = Race.for_user_ballot(@election, current_user)
    @endorsed = @election.candidacies.endorsed
      .includes(:person, race: [:office, :district])
      .order("races.name")
    @measures = BallotMeasure.for_user_ballot(@election, current_user)
      .where.not(gl_position: :no_position)
    @all_measures = BallotMeasure.for_user_ballot(@election, current_user)
    @all_measures_count = @all_measures.count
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
  end

  private

  def set_upcoming_election
    @election = Election.upcoming.first
  end
end
