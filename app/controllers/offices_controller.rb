class OfficesController < ApplicationController
  allow_unauthenticated_access

  def index
    @offices_by_level = Office.includes(:jurisdiction, incumbents: [:person, :district])
      .order(:title)
      .group_by(&:level)
  end

  def show
    @office = Office.includes(:jurisdiction).find_by!(slug: params[:slug])
    @current_incumbents = @office.current_incumbents
    @next_race = @office.next_race
    if @next_race
      @next_race = Race.includes(candidacies: :person).find(@next_race.id)
    end
  end

  def races
    @office = Office.includes(:jurisdiction).find_by!(slug: params[:slug])
    @races = @office.races
      .includes(:election, :district, candidacies: :person)
      .joins(:election)
      .order("elections.date DESC")
    @next_election = Election.upcoming.first
    @upcoming_race = @races.find { |r| r.election.date >= Date.current } if @next_election
  end
end
