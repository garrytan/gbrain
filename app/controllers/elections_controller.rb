class ElectionsController < ApplicationController
  allow_unauthenticated_access
  before_action :set_upcoming_election

  def index
    return render "elections/no_upcoming" unless @election
    @endorsed = @election.candidacies.endorsed
      .includes(:person, race: [:office, :district])
      .order("races.name")
    @measures = @election.ballot_measures
      .where.not(gl_position: :no_position)
      .by_identifier
    @all_measures_count = @election.ballot_measures.count
  end

  def show_race
    @race = Race.includes(:election, :office, :district, candidacies: :person).find(params[:id])
    @election = @race.election
  end

  def ballot
    return render "elections/no_upcoming" unless @election
    @races = Race.for_user_ballot(@election, current_user)
    @measures = @election.ballot_measures.by_identifier
  end

  private

  def set_upcoming_election
    @election = Election.upcoming.first
  end
end
