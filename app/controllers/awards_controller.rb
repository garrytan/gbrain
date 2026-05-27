class AwardsController < ApplicationController
  # Bare /awards/:year just redirects into the ballot — the ballot IS the page.
  def show
    redirect_to award_ballot_path(params[:year])
  end
end
