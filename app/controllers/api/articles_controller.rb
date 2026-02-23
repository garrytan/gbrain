class Api::ArticlesController < Api::BaseController
  # POST /api/articles
  # Accept article submissions from OpenClaw or other trusted clients
  def create
    url = params[:url]
    content = params[:content]

    if url.blank? || content.blank?
      return render json: { status: "error", message: "url and content are required" }, status: :unprocessable_entity
    end

    # Find or create ContentSource by URL (idempotent)
    existing = ContentSource.find_by_url(url)
    if existing
      return render json: { status: "already_exists", content_source_id: existing.id }, status: :ok
    end

    publication = Publication.find_by(slug: params[:publication_slug]) if params[:publication_slug].present?

    source = ContentSource.create!(
      source_url: url,
      source_type: :article,
      title: params[:title],
      raw_content: content,
      author: params[:author],
      published_at: params[:published_at].present? ? Time.zone.parse(params[:published_at]) : nil,
      publication: publication,
      organization: publication&.organization,
      metadata: ContentSource.sanitize_metadata(params[:metadata]),
      last_fetched_at: Time.current
    )

    # Queue async processing (chunk + embed + affinity score)
    ArticleProcessingJob.perform_later(source.id)

    render json: { status: "created", content_source_id: source.id }, status: :created
  rescue ActiveRecord::RecordNotUnique
    # Race condition: another request created the same URL between our check and insert
    existing = ContentSource.find_by_url(url)
    render json: { status: "already_exists", content_source_id: existing&.id }, status: :ok
  rescue ActiveRecord::RecordInvalid => e
    render json: { status: "error", message: e.message }, status: :unprocessable_entity
  end
end
