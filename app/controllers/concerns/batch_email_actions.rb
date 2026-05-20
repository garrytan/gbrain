# Shared per-email CRUD actions for batch email review UIs.
#
# Included by: Admin::UserEmailsController, Admin::GenericEmailRunUserEmailsController
#
# Host controller must define:
#   batch_run         → the parent run record (DigestRun or GenericEmailRun)
#   batch_emails      → the email scope (run.user_emails or run.digest_emails)
#   send_service_for(email) → send a single email
#   generation_job_class    → job class for regeneration (e.g., UserEmailGenerationJob)
#   run_counter_class       → model class for increment_counter calls (e.g., DigestRun)
module BatchEmailActions
  extend ActiveSupport::Concern

  # Cap the recipient list returned by index to a usable window. The React
  # reviewer mounts on the digest show page and immediately fetches
  # /admin/digests/:id/emails.json, AND polls it on an interval while the
  # run is generating. At 5k recipients the uncapped response was the 15-20s
  # post-redirect freeze (and every poll repeated it). Search/filter are
  # already server-side (params[:q] / params[:filter]), so a cap doesn't hide
  # data — admins narrow to find any specific recipient. Mirrors the
  # REVIEW_LIST_LIMIT used by the GenericEmailRun reviewer (the Hotwire
  # sibling that hit the same wall and was capped for the same reason).
  LIST_LIMIT = 250

  included do
    before_action :set_batch_email, only: [:update, :approve, :skip, :unskip, :send_single, :reset, :regenerate, :preview]
    before_action :set_batch_email_with_context, only: [:show]
  end

  # GET .../emails.json
  def index
    base = batch_emails.includes(:user)

    status_counts = base.group(:status).count
    failed_total = status_counts["failed"] || 0
    send_failed = base.where(status: "failed", failed_stage: "sending").count
    generation_failed = base.where(status: "failed", failed_stage: "generation").count

    counts = {
      to_review: %w[pending generating generated approved failed sending].sum { |s| status_counts[s] || 0 },
      failed: failed_total,
      send_failed: send_failed,
      generation_failed: generation_failed,
      skipped: status_counts["skipped"] || 0,
      sent: status_counts["sent"] || 0,
      all: status_counts.values.sum
    }

    scope = case params[:filter]
    when "to_review"
      base.where(status: %w[pending generating generated approved failed sending])
    when "failed"
      base.where(status: "failed")
    when "skipped"
      base.where(status: "skipped")
    when "sent"
      base.where(status: "sent")
    else
      base
    end

    if params[:q].present?
      q = "%#{ActiveRecord::Base.sanitize_sql_like(params[:q])}%"
      scope = scope.joins(:user).where("users.name ILIKE ? OR users.email_address ILIKE ?", q, q)
    end

    total_in_scope = scope.count
    items = scope.order(:id).limit(LIST_LIMIT).map { |e|
      {
        id: e.id,
        user_id: e.user_id,
        user_name: e.user.display_name,
        user_email: e.user.email_address,
        status: e.status,
        subject: e.subject
      }
    }

    render json: {
      items: items,
      counts: counts,
      total_in_scope: total_in_scope,
      list_limit: LIST_LIMIT
    }
  end

  # GET .../emails/:id.json
  def show
    user = @batch_email.user
    screening = user.applicant_screening

    delivery_events = if @batch_email.sent_message_id.present?
      EmailEvent.where(resend_email_id: @batch_email.sent_message_id)
        .order(:created_at)
        .map { |e| { event_type: e.event_type, at: e.created_at.iso8601 } }
    else
      []
    end

    render json: build_email_detail_json(@batch_email, user, screening, delivery_events)
  end

  # PATCH .../emails/:id.json
  def update
    if params[:final_subject].present? || params[:final_body].present?
      @batch_email.update!(
        final_subject: params[:final_subject],
        final_body: params[:final_body]
      )
      @batch_email.compute_diff!
    end

    render json: { id: @batch_email.id, status: @batch_email.status, edited: @batch_email.edited? }
  end

  # POST .../emails/:id/approve.json
  def approve
    if params[:final_subject].present? || params[:final_body].present?
      @batch_email.update!(
        final_subject: params[:final_subject],
        final_body: params[:final_body]
      )
      @batch_email.compute_diff!
    end

    @batch_email.update!(status: "approved", approved_at: Time.current)
    run_counter_class.increment_counter(:approved_count, batch_run.id)

    render json: { id: @batch_email.id, status: "approved" }
  end

  # POST .../emails/:id/skip.json
  def skip
    was_approved = @batch_email.status == "approved"
    @batch_email.update!(status: "skipped", error_message: nil)
    run_counter_class.decrement_counter(:approved_count, batch_run.id) if was_approved

    render json: { id: @batch_email.id, status: "skipped" }
  end

  # POST .../emails/:id/unskip.json
  def unskip
    @batch_email.update!(status: "generated")
    render json: { id: @batch_email.id, status: "generated" }
  end

  # POST .../emails/:id/send_single.json
  def send_single
    if params[:final_subject].present? || params[:final_body].present?
      @batch_email.update!(
        final_subject: params[:final_subject],
        final_body: params[:final_body]
      )
      @batch_email.compute_diff!
    end

    @batch_email.update!(status: "sending", approved_at: Time.current)
    send_service_for(@batch_email)

    render json: { id: @batch_email.id, status: "sending" }
  end

  # POST .../emails/:id/regenerate.json
  def regenerate
    was_approved = @batch_email.status == "approved"
    @batch_email.update!(
      status: "pending",
      generated_subject: nil,
      generated_body: nil,
      final_subject: nil,
      final_body: nil,
      diff: nil,
      error_message: nil
    )
    run_counter_class.decrement_counter(:approved_count, batch_run.id) if was_approved
    generation_job_class.perform_later(@batch_email.id)

    render json: { id: @batch_email.id, status: "pending" }
  end

  # POST .../emails/:id/preview.json
  # Renders the email body through the server-side pipeline so the admin preview
  # matches what gets sent. Accepts an optional `body` param for in-progress edits.
  def preview
    body = params[:body].presence || @batch_email.body
    return render(json: { html: "" }) if body.blank?

    # All event-typed and generic user_emails now render through
    # GenericEmailMailer (the EventMailer was deleted in the consolidation).
    # Migrated user_emails preserve their legacy email_type string for audit
    # but their parent run is a GenericEmailRun, so the mailer reads blocks
    # and renders identically.
    html = if @batch_email.generic_email_run_id.present?
      GenericEmailMailer.ai_generic_email(@batch_email, body_override: body).html_part&.body&.to_s
    else
      ApplicationController.helpers.body_to_html(body, magic_link_urls: {}, shorten_links: false)
    end

    render json: { html: html }
  rescue => e
    Rails.logger.warn("[BatchEmailActions] Preview render failed for #{@batch_email.email_type}: #{e.message}")
    render json: { html: "" }
  end

  # POST .../emails/:id/reset.json
  def reset
    @batch_email.update!(final_subject: nil, final_body: nil, diff: nil)
    render json: { id: @batch_email.id, status: @batch_email.status, edited: false }
  end

  private

  def set_batch_email
    @batch_email = batch_emails.find(params[:id])
  end

  def set_batch_email_with_context
    @batch_email = batch_emails
      .includes(user: [:applicant_screening, :social_connections, :memories])
      .find(params[:id])
  end

  def build_email_detail_json(email, user, screening, delivery_events)
    {
      id: email.id,
      user_id: email.user_id,
      user_name: user.display_name,
      user_email: user.email_address,
      status: email.status,
      generated_subject: email.generated_subject,
      generated_body: email.generated_body,
      final_subject: email.final_subject,
      final_body: email.final_body,
      subject: email.subject,
      body: email.body,
      edited: email.edited?,
      diff: email.diff,
      user_context: email.user_context,
      post_data: email.post_data,
      personal_references: email.personal_references,
      membership_status: email.membership_status,
      affinity_score: screening&.affinity_score,
      admin_rating: user.admin_rating != User::DEFAULT_ADMIN_RATING ? user.admin_rating : nil,
      admin_summary: screening&.admin_summary,
      social_connections: user.social_connections.map { |sc|
        { provider: sc.provider, username: sc.username, profile_url: sc.profile_url, verified: sc.verified_at.present? }
      },
      memories: user.memories.active.high_confidence.order(created_at: :desc).limit(5).map { |m|
        { category: m.category, content: m.content }
      },
      location: user.membership&.location,
      applied_at: user.membership&.applied_at&.iso8601,
      approved_at: user.membership&.approved_at&.iso8601,
      lifetime: user.membership&.lifetime?,
      recommendation: screening&.recommendation,
      affinity_reasoning: screening&.affinity_reasoning,
      flags: screening&.flags,
      essays: user.membership ? {
        why_join: user.membership.why_join,
        civic_issues: user.membership.civic_issues,
        most_broken: user.membership.most_broken,
        influential_leader: user.membership.influential_leader,
        grew_up: user.membership.grew_up,
        civic_anger_story: user.membership.civic_anger_story
      } : nil,
      llm_prompt: email.llm_prompt,
      llm_response: email.llm_response,
      llm_model: email.llm_model,
      input_tokens: email.input_tokens,
      output_tokens: email.output_tokens,
      llm_duration_ms: email.llm_duration_ms,
      error_message: email.error_message,
      failed_stage: email.failed_stage,
      generated_at: email.generated_at,
      approved_at: email.approved_at,
      sent_at: email.sent_at,
      delivery_events: delivery_events,
      # Render full mailer template server-side so the preview matches what gets sent.
      # YSM has structured sections, invites/follow-ups have the RSVP button.
      rendered_preview_html: server_rendered_preview(email)
    }
  end

  def server_rendered_preview(email)
    return nil unless email.body.present?

    # See the preview action's note on routing — all run-attached emails
    # render via GenericEmailMailer post-consolidation.
    if email.generic_email_run_id.present?
      GenericEmailMailer.ai_generic_email(email).html_part&.body&.to_s
    else
      helper = ApplicationController.helpers
      helper.body_to_html(email.body, magic_link_urls: {}, shorten_links: false)
    end
  rescue => e
    Rails.logger.warn("[BatchEmailActions] Preview render failed for #{email.email_type}: #{e.message}")
    nil
  end
end
