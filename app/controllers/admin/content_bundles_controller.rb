class Admin::ContentBundlesController < Admin::BaseController
  def index
    bundles = ContentBundle.includes(:root_content_source, :post).order(created_at: :desc)

    # Filters
    if params[:type].present?
      bundles = bundles.where(bundle_type: params[:type])
    end

    if params[:worthy].present?
      case params[:worthy]
      when "true" then bundles = bundles.worthy
      when "false" then bundles = bundles.not_worthy
      when "nil" then bundles = bundles.worthiness_unevaluated
      end
    end

    if params[:has_post].present?
      bundles = params[:has_post] == "true" ? bundles.joins(:post) : bundles.where.missing(:post)
    end

    @page = (params[:page] || 1).to_i
    @per_page = 30
    @total_count = bundles.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @bundles = bundles.offset((@page - 1) * @per_page).limit(@per_page)
  end

  def show
    @bundle = ContentBundle.includes(
      :root_content_source,
      :post,
      content_bundle_items: { content_source: :content_media }
    ).find(params[:id])
  end

  # POST /admin/content_bundles/:id/resync
  def resync
    @bundle = ContentBundle.find(params[:id])
    BundleResyncJob.perform_later(@bundle.id, verbose: true)

    respond_to do |format|
      format.html { redirect_to admin_content_bundle_path(@bundle), notice: "Resync job queued" }
      format.json { render json: { status: "queued", bundle_id: @bundle.id } }
    end
  end
end
