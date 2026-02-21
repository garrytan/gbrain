class CandidatesController < ApplicationController
  allow_unauthenticated_access

  def show
    @person = Person.find_by!(slug: params[:slug])
    @candidacies = @person.candidacies
      .includes(race: [:election, :office, :district])
      .joins(race: :election)
      .order("elections.date DESC")
  end
end
