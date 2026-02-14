class Api::ArticlesController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login
  skip_before_action :verify_authenticity_token

  before_action :authenticate_api_key!
  before_action :check_rate_limit!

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
      metadata: params[:metadata]&.to_unsafe_h || {},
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

  private

  def authenticate_api_key!
    api_key = Rails.application.credentials.dig(:api, :article_submission_key)
    return render_unauthorized unless api_key.present?

    token = request.headers["Authorization"]&.sub(/^Bearer\s+/, "")
    render_unauthorized unless token == api_key
  end

  def render_unauthorized
    render json: { status: "error", message: "Unauthorized" }, status: :unauthorized
  end

  def check_rate_limit!
    key = "api_articles_rate:#{request.remote_ip}"
    count = Rails.cache.increment(key, 1, expires_in: 1.minute, initial: 0)

    if count.to_i > 60
      render json: { status: "error", message: "Rate limit exceeded (60 req/min)" }, status: :too_many_requests
    end
  end
end
