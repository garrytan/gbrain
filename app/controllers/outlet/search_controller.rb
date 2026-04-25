class Outlet::SearchController < Outlet::BaseController
  allow_unauthenticated_access
  skip_before_action :enforce_gate

  def index
    @query = params[:q].to_s.strip
    typeahead = params[:typeahead] == "true"

    @results = if @query.present?
      SearchService.new(@query, outlet: Current.outlet, typeahead: typeahead, semantic: !typeahead).call
    else
      []
    end

    respond_to do |format|
      format.html
      format.json { render json: { results: @results.map { |r| json_result(r) }, query: @query } }
    end
  end

  private

  def json_result(r)
    {
      type: "post",
      id: r[:id],
      title: r[:title],
      snippet: r[:snippet],
      url: post_path(r[:slug]),
      date: r[:display_date]&.to_date&.strftime("%B %d, %Y")
    }
  end
end
