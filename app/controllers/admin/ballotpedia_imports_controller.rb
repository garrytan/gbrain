class Admin::BallotpediaImportsController < Admin::BaseController
  def index
    @imports = BallotpediaImport.recent.includes(:user).limit(50)
  end

  def show
    @import = BallotpediaImport.find(params[:id])
  end

  def create
    urls = parse_urls(params[:urls])

    if urls.empty?
      redirect_to admin_ballotpedia_imports_path, alert: "Please enter at least one Ballotpedia URL."
      return
    end

    non_ballotpedia = urls.reject { |u| u.include?("ballotpedia.org") }
    if non_ballotpedia.any?
      redirect_to admin_ballotpedia_imports_path, alert: "All URLs must be from ballotpedia.org. Invalid: #{non_ballotpedia.first}"
      return
    end

    import = BallotpediaImport.create!(user: current_user, urls: urls)
    BallotpediaImportJob.perform_later(import.id)

    redirect_to admin_ballotpedia_import_path(import), notice: "Import started for #{urls.size} URL(s)."
  end

  def import_status
    import = BallotpediaImport.find(params[:id])
    render json: {
      status: import.status,
      results: import.results,
      races_created: import.races_created,
      candidates_created: import.candidates_created,
      measures_created: import.measures_created,
      error_message: import.error_message
    }
  end

  private

  def parse_urls(raw)
    return [] if raw.blank?
    raw.split(/[\n\r]+/).map(&:strip).reject(&:blank?).uniq
  end
end
