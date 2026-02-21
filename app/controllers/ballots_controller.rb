class BallotsController < ApplicationController
  allow_unauthenticated_access

  def index
    @election = Election.upcoming.first
    return render "elections/no_upcoming" unless @election
    @measures = @election.ballot_measures.by_identifier
  end
end
