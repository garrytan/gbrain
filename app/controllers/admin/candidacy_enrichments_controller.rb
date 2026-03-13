class Admin::CandidacyEnrichmentsController < Admin::BaseController
  before_action :set_election_and_run
  before_action :set_candidacy, only: [:show, :update, :approve]

  def index
    candidacies = @run.candidacies.includes(:person, :race).order("people.name")

    render json: candidacies.map { |c|
      {
        id: c.id,
        person_name: c.person.name,
        race_name: c.race.to_s,
        bio_status: c.bio_status
      }
    }
  end

  def show
    render json: {
      id: @candidacy.id,
      person_name: @candidacy.person.name,
      race_name: @candidacy.race.to_s,
      bio: @candidacy.bio,
      bio_status: @candidacy.bio_status,
      photo_url: @candidacy.photo_url,
      ballotpedia_url: @candidacy.ballotpedia_url,
      campaign_website: @candidacy.campaign_website,
      vote_smart_data: @candidacy.vote_smart_data,
      data_sources: @candidacy.data_sources,
      education: @candidacy.education,
      previous_offices: @candidacy.previous_offices,
      social_links: @candidacy.social_links
    }
  end

  def update
    @candidacy.update!(bio: params[:bio])
    render json: { id: @candidacy.id, bio: @candidacy.bio }
  end

  def approve
    was_approved = @candidacy.bio_status == "approved"
    @candidacy.update!(bio_status: "approved")
    EnrichmentRun.increment_counter(:approved_count, @run.id) unless was_approved

    render json: { id: @candidacy.id, bio_status: "approved" }
  end

  private

  def set_election_and_run
    @election = Election.find(params[:election_id])
    @run = @election.enrichment_runs.find(params[:enrichment_run_id])
  end

  def set_candidacy
    @candidacy = @run.candidacies.find(params[:id])
  end
end
