class Admin::MembershipsController < Admin::BaseController
  after_action :bust_nav_cache, only: %i[approve reject unreject skip unskip archive unarchive block]

  def index
    memberships = Membership.includes(user: [:applicant_screening, { user_notes: :author }]).order(created_at: :desc)

    if params[:status].present?
      memberships = memberships.where(status: params[:status])
    else
      memberships = memberships.applied
    end

    @pagy, @memberships = pagy(memberships, limit: 20)

    # Batch preload exchange counts for v2 members
    conversation_ids = @memberships.select(&:v2?).filter_map(&:outreach_conversation_id)
    outbound = conversation_ids.any? ?
      UserEmail.where(conversation_id: conversation_ids, status: %w[approved sent]).group(:conversation_id).count : {}
    inbound = conversation_ids.any? ?
      UserReply.where(conversation_id: conversation_ids).group(:conversation_id).count : {}
    @exchange_counts = @memberships.each_with_object({}) do |m, h|
      next unless m.v2? && m.outreach_conversation_id
      h[m.id] = (outbound[m.outreach_conversation_id] || 0) + (inbound[m.outreach_conversation_id] || 0)
    end
  end

  def show
    @membership = Membership.includes(:approved_by).find(params[:id])
    @block_list_matches = BlockListMatcher.check_user(@membership.user)
    @screening = @membership.user.applicant_screening
    @social_connections = @membership.user.social_connections.order(:provider, :created_at)
  end

  # GET /admin/memberships/review
  # HTML: renders React mount point
  # JSON: lightweight sidebar list with server-side filtering/search/pagination
  #
  # Params:
  #   filter: to_review | skipped | sent | all (default: all)
  #   q:      search by user name or email (ILIKE)
  #   page:   page number for pagination (default: 1)
  def review
    respond_to do |format|
      format.html # renders review.html.erb (React mount point)
      format.json do
        base = Membership.where(status: %w[applied approved archived blocked])
          .includes(user: [:applicant_screening, :social_connections], approved_by: [])
          .order(Arel.sql("COALESCE(memberships.last_activity_at, memberships.created_at) DESC"))

        # Batch preload welcome email statuses for filtering (lightweight)
        all_user_ids = base.pluck(:user_id)
        welcome_statuses = UserEmail.welcomes.where(user_id: all_user_ids)
          .order(created_at: :desc)
          .pluck(:user_id, :status)
          .uniq(&:first)
          .to_h

        # Batch preload awaiting_reply state for v2 members
        # Compare latest outbound (sent email) vs latest inbound (reply) per conversation
        all_conv_ids = base.select(&:v2?).filter_map(&:outreach_conversation_id)
        latest_outbound = all_conv_ids.any? ?
          UserEmail.where(conversation_id: all_conv_ids, status: %w[approved sent sending])
            .group(:conversation_id).maximum(:sent_at) : {}
        latest_inbound = all_conv_ids.any? ?
          UserReply.where(conversation_id: all_conv_ids)
            .group(:conversation_id).maximum(:created_at) : {}
        awaiting_reply_conv_ids = Set.new
        all_conv_ids.each do |cid|
          out_at = latest_outbound[cid]
          in_at = latest_inbound[cid]
          # Awaiting reply = we sent something and either no reply yet, or our last send is newer than their last reply
          awaiting_reply_conv_ids.add(cid) if out_at && (in_at.nil? || out_at > in_at)
        end

        # Compute counts from full set before filtering
        counts = compute_review_counts(base, welcome_statuses, awaiting_reply_conv_ids)

        # Apply filter
        scope = apply_review_filter(base, params[:filter], welcome_statuses, awaiting_reply_conv_ids)

        # Search by user name or email
        if params[:q].present?
          q = "%#{ActiveRecord::Base.sanitize_sql_like(params[:q])}%"
          scope = scope.joins(:user).where("users.name ILIKE ? OR users.email_address ILIKE ?", q, q)
        end

        # Paginate
        @pagy, memberships = pagy(scope, limit: 1000)

        # Batch preload exchange counts for v2 members (2 queries, no N+1)
        conversation_ids = memberships.select(&:v2?).filter_map(&:outreach_conversation_id)
        outbound_counts = conversation_ids.any? ?
          UserEmail.where(conversation_id: conversation_ids, status: %w[approved sent])
            .group(:conversation_id).count : {}
        inbound_counts = conversation_ids.any? ?
          UserReply.where(conversation_id: conversation_ids)
            .group(:conversation_id).count : {}

        # Lightweight serialization for sidebar
        items = memberships.map { |m|
          email_status = welcome_statuses[m.user_id]
          ec = if m.v2? && m.outreach_conversation_id
            (outbound_counts[m.outreach_conversation_id] || 0) +
              (inbound_counts[m.outreach_conversation_id] || 0)
          end
          awaiting = m.v2? && m.outreach_conversation_id && awaiting_reply_conv_ids.include?(m.outreach_conversation_id)
          item = {
            id: m.id,
            label: m.user.display_name,
            sub_label: m.user.email_address,
            status: derive_review_status(m, email_status),
            score: m.user.applicant_screening&.affinity_score,
            outreach_step: m.outreach_step,
            exchange_count: ec,
            last_activity_at: m.last_activity_at&.iso8601
          }
          item[:awaiting_reply] = true if awaiting
          item
        }

        render json: {
          items: items,
          counts: counts,
          page: @pagy.page,
          pages: @pagy.pages,
          has_more: @pagy.page < @pagy.pages
        }
      end
    end
  end

  # GET /admin/memberships/:id/review_detail.json
  # Full detail for selected membership (essays, screening, welcome email bodies)
  def review_detail
    membership = Membership.includes(user: [:applicant_screening, :social_connections, :user_emails])
      .find(params[:id])

    welcome_email = UserEmail.welcomes.where(user_id: membership.user_id).order(created_at: :desc).first

    # Batch preload delivery events (1 query)
    delivery_events = if welcome_email&.sent_message_id.present?
      EmailEvent.where(resend_email_id: welcome_email.sent_message_id)
        .order(:created_at)
        .group_by(&:resend_email_id)
    else
      {}
    end

    # Address-level bounces (1 query)
    addr = membership.user.email_address&.strip&.downcase
    address_bounces = if addr.present?
      EmailEvent.where(email_address: addr, event_type: %w[bounced complained])
        .order(:created_at)
        .group_by { |e| e.email_address.strip.downcase }
    else
      {}
    end

    # Outreach data
    outreach_emails = membership.user.user_emails.outreach.where.not(status: "cancelled").order(created_at: :desc)
    outreach_email = outreach_emails.first
    conversation_thread = membership.conversation_thread if membership.outreach_conversation_id.present?

    # Preview-time signoff resolution: for drafts not yet sent, resolve {{signoff}}
    # in the body using the viewing admin's name so each admin sees their own signature
    # in the editor (keyed on current_user, not persisted). Send/queue actions persist
    # the resolved value to final_body. Once sent_by is set, show the body as it was
    # actually sent (don't re-resolve).
    resolve_preview = ->(email) {
      return email.body if email.sent_by.present? || email.final_body.present?
      UserEmail.resolve_signoff_in(email.body, current_user.name)
    }
    resolve_generated = ->(email) {
      return email.generated_body if email.sent_by.present? || email.final_body.present?
      UserEmail.resolve_signoff_in(email.generated_body, current_user.name)
    }

    render json: serialize_for_review(membership, welcome_email, delivery_events, address_bounces).merge(
      outreach: {
        step: membership.outreach_step,
        conversation_id: membership.outreach_conversation_id,
        extracted_profile_data: membership.extracted_profile_data,
        shared_personal_example: membership.shared_personal_example?,
        score_history: membership.user.applicant_screening&.score_history,
        conversation_thread: conversation_thread || [],
        current_draft: outreach_email && outreach_email.status.in?(%w[generating generated]) ? {
          id: outreach_email.id,
          step: outreach_email.outreach_step,
          status: outreach_email.status,
          subject: outreach_email.subject,
          body: resolve_preview.call(outreach_email),
          generated_subject: outreach_email.generated_subject,
          generated_body: resolve_generated.call(outreach_email),
          metadata: outreach_email.try(:metadata) || {}
        } : nil,
        drafts: outreach_emails.map { |e|
          {
            id: e.id,
            step: e.outreach_step,
            status: e.status,
            subject: e.subject,
            body: resolve_preview.call(e),
            generated_subject: e.generated_subject,
            generated_body: resolve_generated.call(e),
            final_subject: e.final_subject,
            final_body: e.final_body,
            sent_at: e.sent_at&.iso8601,
            approved_at: e.approved_at&.iso8601,
            metadata: e.try(:metadata) || {}
          }
        }
      }
    )
  end

  # Approve flow: ownership check runs BEFORE approve! so a validation failure
  # never leaves the membership approved with no welcome email processed.
  #
  #   applied ──approve!──► approved
  #                           │
  #               ┌───────────┴───────────┐
  #          queue_welcome           send_welcome
  #          (status→approved)       (status→approved + WelcomeMailJob)
  #
  def approve
    @membership = Membership.find(params[:id])
    welcome = nil

    if params[:send_welcome] || params[:queue_welcome]
      # Validate ownership BEFORE approving so a 422 doesn't leave
      # the membership approved with no welcome email processed.
      welcome = if params[:welcome_email_id].present?
        @membership.user.welcome_emails.find_by(id: params[:welcome_email_id])
      else
        @membership.user.welcome_emails.last
      end

      if params[:welcome_email_id].present? && welcome.nil?
        Rails.logger.error "[MembershipsController#approve] BLOCKED: welcome_email_id=#{params[:welcome_email_id]} not found for user #{@membership.user_id}. Possible cross-person contamination."
        respond_to do |format|
          format.html { redirect_to admin_membership_path(@membership), alert: "Welcome email not found for this applicant." }
          format.json { render json: { error: "Welcome email #{params[:welcome_email_id]} does not belong to this applicant" }, status: :unprocessable_entity }
        end
        return
      end
    end

    @membership.approve!(approved_by: current_user)
    AdminAuditEvent.log!(action: "approve_membership", target: @membership)

    if welcome && welcome.status == "generated"
      # Save edits if provided
      if params[:final_body].present?
        welcome.update!(final_subject: params[:final_subject], final_body: params[:final_body])
        welcome.compute_diff!
      end

      if params[:queue_welcome]
        # Queue only: mark as approved without sending
        welcome.update!(
          status: "approved",
          approved_at: Time.current,
          final_subject: welcome.final_subject || welcome.generated_subject,
          final_body: welcome.final_body || welcome.generated_body
        )
      else
        # Send immediately via job (deliver_now + mark_sent! in one shot)
        welcome.update!(
          status: "approved",
          approved_at: Time.current,
          final_subject: welcome.final_subject || welcome.generated_subject,
          final_body: welcome.final_body || welcome.generated_body
        )
        WelcomeMailJob.perform_later(welcome.id)
      end
    end

    respond_to do |format|
      format.html { redirect_to admin_memberships_path, notice: "Application approved. Member can now activate." }
      format.json { render json: { status: "approved" } }
    end
  end

  def submit_draft
    @membership = Membership.find(params[:id])

    unless @membership.draft?
      respond_to do |format|
        format.html { redirect_to admin_membership_path(@membership), alert: "Cannot submit — membership is #{@membership.status}, not draft." }
        format.json { render json: { error: "Cannot submit — membership is #{@membership.status}, not draft." }, status: :unprocessable_entity }
      end
      return
    end

    @membership.submit_as_admin!
    AdminAuditEvent.log!(action: "submit_draft", target: @membership)

    respond_to do |format|
      format.html { redirect_back fallback_location: admin_membership_path(@membership), notice: "Draft moved to review queue." }
      format.json { render json: { status: "applied" } }
    end
  end

  def reject
    @membership = Membership.find(params[:id])
    @membership.reject!
    AdminAuditEvent.log!(action: "reject_membership", target: @membership)

    respond_to do |format|
      format.html { redirect_to admin_memberships_path, notice: "Application rejected." }
      format.json { render json: { status: "rejected" } }
    end
  end

  def unreject
    @membership = Membership.find(params[:id])
    unless @membership.rejected?
      respond_to do |format|
        format.html { redirect_to admin_membership_path(@membership), alert: "Cannot unreject — membership is #{@membership.status}, not rejected." }
        format.json { render json: { error: "Cannot unreject — membership is #{@membership.status}, not rejected." }, status: :unprocessable_entity }
      end
      return
    end
    @membership.unreject!
    AdminAuditEvent.log!(action: "unreject_membership", target: @membership)

    respond_to do |format|
      format.html { redirect_to admin_membership_path(@membership), notice: "Rejection reverted. Application is back in the queue." }
      format.json { render json: { status: "applied" } }
    end
  end

  def regenerate_welcome
    @membership = Membership.find(params[:id])
    user = @membership.user

    # Capture previous corrections (diff) before destroying
    previous_diff = user.welcome_emails.last&.diff

    # Delete existing unsent welcome emails, create placeholder, queue job
    user.welcome_emails.where.not(status: "sent").destroy_all
    UserEmail.create!(user: user, email_type: "welcome", status: "generating")
    WelcomeEmailGenerationJob.perform_later(user.id, corrections: previous_diff)

    respond_to do |format|
      format.html { redirect_to admin_membership_path(@membership), notice: "Welcome email regenerating..." }
      format.json { render json: { status: "regenerating" } }
    end
  end

  def batch_generate_welcome
    memberships = Membership.applied.where(outreach_conversation_id: nil).includes(:user)
    user_ids = memberships.map(&:user_id)
    existing_user_ids = UserEmail.welcomes.where(user_id: user_ids).pluck(:user_id)
    missing = memberships.reject { |m| existing_user_ids.include?(m.user_id) }

    missing.each do |m|
      UserEmail.create!(user: m.user, email_type: "welcome", status: "generating")
      WelcomeEmailGenerationJob.perform_later(m.user_id)
    end
    render json: { queued: missing.size }
  end

  def batch_generate_outreach
    memberships = Membership.applied.includes(:user)
      .where(outreach_conversation_id: nil)
      .where(membership_version: Membership::VERSION_CONVERSATIONAL)
    user_ids = memberships.map(&:user_id)
    existing_user_ids = UserEmail.outreach
      .where(user_id: user_ids, outreach_step: "step_1")
      .where.not(status: %w[failed cancelled])
      .pluck(:user_id)
    missing = memberships.reject { |m| existing_user_ids.include?(m.user_id) }

    missing.each do |m|
      # Clean up failed/cancelled step_1 emails before regenerating
      m.user.user_emails.outreach
        .where(outreach_step: "step_1", status: %w[failed cancelled])
        .destroy_all
      OutreachEmailGenerationJob.perform_later(m.user_id, step: "step_1")
    end
    render json: { queued: missing.size }
  end

  def send_queued_welcomes
    welcomes = UserEmail.welcomes.where(status: "approved").includes(:user)
    results = ResendBatchSender.new.send_batch!(welcomes,
      mailer_method: ->(email) { UserMailer.welcome(email) }
    )
    render json: results
  end

  def send_queued_outreach
    outreach = UserEmail.outreach.where(status: "approved").includes(:user)
    results = ResendBatchSender.new.send_batch!(outreach,
      mailer_method: ->(email) { UserMailer.outreach(email) },
      on_sent: ->(email) {
        if email.outreach_step&.start_with?("step_")
          membership = email.user&.membership
          membership&.update!(shared_personal_example: true) unless membership&.shared_personal_example?
        end
      }
    )
    Rails.logger.info "[send_queued_outreach] Batch result: #{results.inspect}"
    render json: results
  end

  def retry_failed_welcomes
    failed = UserEmail.welcomes.where(status: "failed")
    results = ResendBatchSender.retry_failed!(failed,
      mailer_method: ->(email) { UserMailer.welcome(email) }
    )
    render json: results
  end

  def retry_stuck_sending
    # Find welcome emails stuck in "sending" for > 15 minutes (OVERALL_TIMEOUT).
    # Idempotent: only processes emails currently in "sending" status, so
    # clicking retry twice won't re-process emails that already transitioned.
    stuck = UserEmail.welcomes
      .where(status: "sending")
      .where("updated_at < ?", 15.minutes.ago)
      .lock("FOR UPDATE SKIP LOCKED") # Prevent concurrent retries from double-processing

    already_delivered = 0
    to_resend_ids = []

    stuck.find_each do |email|
      # Check if Resend already delivered this email (webhook arrived but job died before updating status)
      if email.sent_message_id.present? &&
         EmailEvent.exists?(resend_email_id: email.sent_message_id, event_type: "delivered")
        email.update!(status: "sent", sent_at: Time.current)
        already_delivered += 1
      else
        to_resend_ids << email.id
      end
    end

    # Reset to "approved" so ResendBatchSender can pick them up
    UserEmail.where(id: to_resend_ids).update_all(
      status: "approved", error_message: nil, retry_count: 0, updated_at: Time.current
    )

    results = if to_resend_ids.any?
      ResendBatchSender.new.send_batch!(
        UserEmail.where(id: to_resend_ids),
        mailer_method: ->(email) { UserMailer.welcome(email) }
      )
    else
      { sent: 0, failed: 0, skipped: 0, errors: [] }
    end

    results[:already_delivered] = already_delivered
    render json: results
  end

  def batch_regenerate_welcome
    memberships = Membership.applied.includes(:user)

    memberships.each do |m|
      previous_diff = m.user.welcome_emails.last&.diff
      m.user.welcome_emails.where.not(status: "sent").destroy_all
      UserEmail.create!(user: m.user, email_type: "welcome", status: "generating")
      WelcomeEmailGenerationJob.perform_later(m.user_id, corrections: previous_diff)
    end

    render json: { queued: memberships.size }
  end

  def unapprove
    @membership = Membership.find(params[:id])
    unless @membership.approved?
      redirect_to admin_membership_path(@membership), alert: "Cannot unapprove — membership is #{@membership.status}, not approved."
      return
    end
    @membership.unapprove!
    AdminAuditEvent.log!(action: "unapprove_membership", target: @membership)
    redirect_to admin_membership_path(@membership), notice: "Approval reverted. Application is back in the queue."
  end

  def grant_lifetime
    @membership = Membership.find(params[:id])
    @membership.grant_lifetime!
    AdminAuditEvent.log!(action: "grant_lifetime", target: @membership)
    redirect_to admin_membership_path(@membership), notice: "Lifetime membership granted."
  end

  def resync_x
    @membership = Membership.find(params[:id])
    user = @membership.user
    screening = user.applicant_screening

    if screening.nil?
      redirect_to admin_membership_path(@membership), alert: "No screening record exists."
      return
    end

    x_conn = user.social_connections.active.x.first
    unless x_conn
      redirect_to admin_membership_path(@membership), alert: "No X account connected."
      return
    end

    # Clear X snapshot to force re-fetch
    snapshot = screening.profile_snapshot || {}
    snapshot.delete("x")
    screening.update!(profile_snapshot: snapshot, screening_status: "pending")

    # Run inline so admin gets immediate feedback
    ApplicantScreeningJob.perform_now(user.id)
    redirect_to admin_membership_path(@membership), notice: "X data resynced successfully."
  rescue => e
    redirect_to admin_membership_path(@membership), alert: "Resync failed: #{e.message.truncate(100)}"
  end

  def skip
    membership = Membership.find(params[:id])
    membership.update!(skipped_at: Time.current)
    AdminAuditEvent.log!(action: "skip_membership", target: membership)
    render json: { status: "skipped" }
  end

  def unskip
    membership = Membership.find(params[:id])
    membership.update!(skipped_at: nil)
    AdminAuditEvent.log!(action: "unskip_membership", target: membership)
    render json: { status: "unskipped" }
  end

  def archive
    membership = Membership.find(params[:id])
    membership.archive!
    AdminAuditEvent.log!(action: "archive_membership", target: membership)
    render json: { status: "archived" }
  rescue ActiveRecord::RecordInvalid => e
    render json: { error: e.message }, status: :unprocessable_entity
  end

  def unarchive
    membership = Membership.find(params[:id])
    membership.unarchive!
    AdminAuditEvent.log!(action: "unarchive_membership", target: membership)
    render json: { status: "applied" }
  rescue ActiveRecord::RecordInvalid => e
    render json: { error: e.message }, status: :unprocessable_entity
  end

  def block
    membership = Membership.find(params[:id])
    membership.block!
    AdminAuditEvent.log!(action: "block_membership", target: membership)
    render json: { status: "blocked" }
  rescue ActiveRecord::RecordInvalid => e
    render json: { error: e.message }, status: :unprocessable_entity
  end

  def save_welcome_edits
    membership = Membership.find(params[:id])
    welcome = membership.user.welcome_emails.find(params[:welcome_email_id])
    welcome.update!(final_subject: params[:final_subject], final_body: params[:final_body])
    welcome.compute_diff!
    render json: { saved: true, edited: welcome.edited? }
  end

  def save_outreach_edits
    membership = Membership.find(params[:id])
    email = membership.user.user_emails.outreach.find(params[:outreach_email_id])
    email.update!(final_subject: params[:final_subject], final_body: params[:final_body])
    email.compute_diff! if email.respond_to?(:compute_diff!)
    render json: { saved: true }
  end

  def rescore
    @membership = Membership.find(params[:id])
    user = @membership.user
    screening = user.applicant_screening

    if screening.nil?
      redirect_to admin_membership_path(@membership), alert: "No screening record exists."
      return
    end

    # Re-run scoring only (keeps existing social data, block list)
    ApplicantScreeningService.new(user).rescore!
    screening.reload
    redirect_to admin_membership_path(@membership), notice: "Re-scored: #{screening.affinity_score} (#{screening.recommendation})"
  rescue => e
    redirect_to admin_membership_path(@membership), alert: "Rescore failed: #{e.message.truncate(100)}"
  end

  def resync_linkedin
    @membership = Membership.find(params[:id])
    user = @membership.user
    screening = user.applicant_screening

    if screening.nil?
      redirect_to admin_membership_path(@membership), alert: "No screening record exists."
      return
    end

    linkedin_conn = user.social_connections.active.linkedin.first
    unless linkedin_conn
      redirect_to admin_membership_path(@membership), alert: "No LinkedIn account connected."
      return
    end

    # Clear LinkedIn snapshot to force re-fetch
    snapshot = screening.profile_snapshot || {}
    snapshot.delete("linkedin")
    screening.update!(profile_snapshot: snapshot, screening_status: "pending")

    # Run inline so admin gets immediate feedback
    ApplicantScreeningJob.perform_now(user.id)
    redirect_to admin_membership_path(@membership), notice: "LinkedIn data resynced successfully."
  rescue => e
    redirect_to admin_membership_path(@membership), alert: "Resync failed: #{e.message.truncate(100)}"
  end

  # ─── Outreach actions ──────────────────────────────────────────

  # POST /admin/memberships/:id/generate_outreach
  # Generates an outreach email for the given step.
  def generate_outreach
    membership = Membership.find(params[:id])
    step = params[:step]

    unless step.present?
      render json: { error: "step is required" }, status: :unprocessable_entity
      return
    end

    # Clear existing unsent drafts for this step so regeneration produces fresh content,
    # then create a "generating" placeholder so the frontend can poll for completion.
    # (matches the regenerate_welcome pattern)
    membership.user.user_emails
      .where(email_type: "outreach", outreach_step: step)
      .where.not(status: "sent")
      .destroy_all

    # Validate conversation_id — user_emails.conversation_id has a self-referential FK
    # to user_emails.id, so an invalid value causes PG::ForeignKeyViolation.
    # Auto-repair from the user's most recent sent outreach email if mismatched.
    conv_id = membership.outreach_conversation_id
    if conv_id && !UserEmail.exists?(conv_id)
      correct_id = membership.user.user_emails.outreach.where(status: "sent").order(created_at: :desc).pick(:conversation_id)
      if correct_id && UserEmail.exists?(correct_id)
        membership.update!(outreach_conversation_id: correct_id)
        conv_id = correct_id
        Rails.logger.warn "[generate_outreach] Auto-repaired conversation_id for membership #{membership.id}: #{membership.outreach_conversation_id_before_last_save} → #{correct_id}"
      else
        conv_id = nil
      end
    end

    UserEmail.create!(
      user: membership.user,
      email_type: "outreach",
      outreach_step: step,
      status: "generating",
      conversation_id: conv_id
    )

    OutreachEmailGenerationJob.perform_later(membership.user_id, step: step, corrections: params[:corrections])
    AdminAuditEvent.log!(action: "generate_outreach", target: membership, metadata: { step: step })
    render json: { status: "generating", step: step }
  end

  # POST /admin/memberships/:id/send_outreach
  # Sends a generated outreach email. Saves edits if provided.
  def send_outreach
    membership = Membership.find(params[:id])
    email = membership.user.user_emails.outreach.find(params[:outreach_email_id])

    unless email.status == "generated"
      render json: { error: "Email is #{email.status}, not generated" }, status: :unprocessable_entity
      return
    end

    # Save edits if provided. If admin didn't edit, resolve the {{signoff}}
    # placeholder using the sending admin's name so recipients see the real
    # sender's sign-off (not a stale template token).
    if params[:final_body].present?
      email.update!(final_subject: params[:final_subject], final_body: params[:final_body])
      email.compute_diff! if email.respond_to?(:compute_diff!)
    elsif email.final_body.blank?
      email.update!(
        final_subject: email.generated_subject,
        final_body: UserEmail.resolve_signoff_in(email.generated_body, current_user.name)
      )
      email.compute_diff! if email.respond_to?(:compute_diff!)
    end

    email.update!(sent_by_id: current_user.id) if email.sent_by_id.nil?

    OutreachStepService.approve_and_queue!(email)

    # Update outreach step on membership
    if Membership.valid_outreach_step?(email.outreach_step)
      membership.update!(outreach_step: email.outreach_step)
    end

    # Link conversation if first outreach
    if membership.outreach_conversation_id.blank? && email.conversation_id.present?
      membership.update!(outreach_conversation_id: email.conversation_id)
    end
    AdminAuditEvent.log!(action: "send_outreach", target: membership, metadata: { step: email.outreach_step, email_id: email.id })
    render json: { status: "sending", email_id: email.id }
  end

  # POST /admin/memberships/:id/queue_outreach
  # Queue a generated outreach email for batch sending (no immediate send).
  def queue_outreach
    membership = Membership.find(params[:id])
    email = membership.user.user_emails.outreach.find(params[:outreach_email_id])

    unless email.status == "generated"
      render json: { error: "Email is #{email.status}, not generated" }, status: :unprocessable_entity
      return
    end

    # Save edits if provided. Otherwise resolve the {{signoff}} placeholder so
    # recipients see the real sender's sign-off (not a stale template token).
    if params[:final_body].present?
      email.update!(final_subject: params[:final_subject], final_body: params[:final_body])
      email.compute_diff! if email.respond_to?(:compute_diff!)
    end

    # Queue only — no OutreachMailJob
    email.update!(
      status: "approved",
      approved_at: Time.current,
      sent_by_id: email.sent_by_id || current_user.id,
      final_subject: email.final_subject || email.generated_subject,
      final_body: email.final_body || UserEmail.resolve_signoff_in(email.generated_body, current_user.name)
    )

    # Update outreach step on membership
    if Membership.valid_outreach_step?(email.outreach_step)
      membership.update!(outreach_step: email.outreach_step)
    end

    # Link conversation if first outreach
    if membership.outreach_conversation_id.blank? && email.conversation_id.present?
      membership.update!(outreach_conversation_id: email.conversation_id)
    end

    AdminAuditEvent.log!(action: "queue_outreach", target: membership, metadata: { step: email.outreach_step, email_id: email.id })
    render json: { status: "approved", email_id: email.id }
  rescue ActiveRecord::RecordInvalid => e
    render json: { error: e.message }, status: :unprocessable_entity
  end

  # DELETE /admin/memberships/:id/delete_outreach
  # Cancel/delete an unsent outreach email. Sets status to 'cancelled' (soft delete).
  # Generating emails are cancelled so the in-flight job bails gracefully.
  def delete_outreach
    membership = Membership.find(params[:id])
    email = membership.user.user_emails.outreach.find(params[:outreach_email_id])

    # Atomic conditional update to avoid TOCTOU race: an approved email
    # racing to sending between the check and update would be missed.
    deletable = %w[generating generated pending failed approved]
    affected = UserEmail.where(id: email.id, status: deletable).update_all(status: "cancelled")
    if affected.zero?
      render json: { error: "Cannot delete a #{email.reload.status} email" }, status: :unprocessable_entity
      return
    end

    email.reload
    AdminAuditEvent.log!(action: "delete_outreach_draft", target: membership,
      metadata: { step: email.outreach_step, email_id: email.id })
    render json: { status: "deleted" }
  end

  # POST /admin/memberships/:id/decide
  # Accept or reject at any stage. Optionally generates/sends an email.
  def decide
    membership = Membership.find(params[:id])
    decision = params[:decision]
    with_email = params[:with_email] != "false" && params[:with_email] != false

    case decision
    when "accept"
      OutreachStepService.accept!(membership, with_email: with_email, approved_by: current_user)
      AdminAuditEvent.log!(action: "accept_membership", target: membership, metadata: { with_email: with_email })
      render json: { status: "approved" }
    when "reject"
      OutreachStepService.reject!(membership, with_email: with_email)
      AdminAuditEvent.log!(action: "reject_membership", target: membership, metadata: { with_email: with_email })
      render json: { status: "rejected" }
    else
      render json: { error: "decision must be 'accept' or 'reject'" }, status: :unprocessable_entity
    end
  end

  # POST /admin/memberships/:id/simulate_reply
  # Dev-only: simulate an applicant replying to the latest outreach email.
  def simulate_reply
    unless Rails.env.local?
      render json: { error: "Only available in development" }, status: :forbidden
      return
    end

    membership = Membership.find(params[:id])
    conversation_id = membership.outreach_conversation_id

    unless conversation_id
      render json: { error: "No outreach conversation" }, status: :unprocessable_entity
      return
    end

    # Find the most recent sent outreach email in this conversation
    last_email = UserEmail.where(conversation_id: conversation_id, status: "sent")
                          .order(created_at: :desc).first

    unless last_email
      render json: { error: "No sent outreach email to reply to" }, status: :unprocessable_entity
      return
    end

    body = params[:body].presence || "Thanks for reaching out! This is a simulated reply for testing."
    user = membership.user

    begin
      reply = UserReply.create!(
        user_email: last_email,
        user: user,
        conversation_id: conversation_id,
        raw_body: body,
        extracted_body: body,
        from_email: user.email_address,
        subject: "Re: #{last_email.subject}",
        message_id: "<sim-#{SecureRandom.hex(8)}@dev.garryslist.org>",
        in_reply_to: last_email.reply_to_address,
        processing_status: "pending",
        received_at: Time.current
      )
    rescue ActiveRecord::RecordInvalid => e
      render json: { error: "Failed to create reply: #{e.message}" }, status: :unprocessable_entity
      return
    end

    # Same entry point as the real Resend webhook path:
    #   Resend webhook → InboundEmailHandler → ProcessUserReplyJob.perform_later
    # The job chain handles the rest: ProcessUserReply → Rescorer → Intelligence → AutoDraft
    ProcessUserReplyJob.perform_later(reply.id)
    Rails.logger.info("[simulate_reply] Queued ProcessUserReplyJob for reply ##{reply.id}, user #{user.id}")

    render json: {
      id: reply.id,
      conversation_id: conversation_id,
      status: "queued",
      reply: {
        type: "inbound",
        at: reply.created_at.iso8601,
        body: reply.extracted_body || reply.raw_body,
        from: reply.from_email
      }
    }
  end

  private

  # Derive a single display status for a membership, matching the client-side getDisplayStatus logic.
  #
  #   rejected  → 'rejected'
  #   skipped   → 'skipped'
  #   bounced   → 'bounced'
  #   no email  → 'pending'
  #   otherwise → welcome_email.status
  def derive_review_status(membership, email_status)
    return "archived" if membership.status == "archived"
    return "blocked" if membership.status == "blocked"
    return "rejected" if membership.status == "rejected"
    return "skipped" if membership.skipped_at.present?
    return "bounced" if email_status == "bounced"
    return "pending" unless email_status
    email_status
  end

  def apply_review_filter(base, filter, welcome_statuses, awaiting_reply_conv_ids = Set.new)
    case filter
    when "to_review"
      # Exclude sent, sending, bounced, skipped, rejected, archived, blocked, AND awaiting_reply
      sent_user_ids = welcome_statuses.select { |_, s| %w[sent sending bounced].include?(s) }.keys
      scope = base.where(skipped_at: nil).where.not(status: %w[rejected archived blocked])
      scope = scope.where.not(user_id: sent_user_ids) if sent_user_ids.any?
      # Exclude v2 members where we're awaiting their reply
      # Must use OR with NULL check — WHERE NOT IN (...) excludes NULL values in SQL
      if awaiting_reply_conv_ids.any?
        scope = scope.where(outreach_conversation_id: nil)
          .or(scope.where.not(outreach_conversation_id: awaiting_reply_conv_ids.to_a))
      end
      scope
    when "awaiting_reply"
      # V2 members where last outbound is newer than last inbound (waiting on applicant)
      return base.none if awaiting_reply_conv_ids.empty?
      base.where(skipped_at: nil).where.not(status: %w[rejected archived blocked sent sending bounced])
        .where(outreach_conversation_id: awaiting_reply_conv_ids.to_a)
    when "skipped"
      # Skipped, rejected, or bounced (not archived/blocked — those have their own tab)
      bounced_user_ids = welcome_statuses.select { |_, s| s == "bounced" }.keys
      scope = base.where.not(skipped_at: nil)
        .or(base.where(status: "rejected"))
      scope = scope.or(base.where(user_id: bounced_user_ids)) if bounced_user_ids.any?
      scope
    when "archived"
      base.where(status: %w[archived blocked])
    when "sent"
      sent_user_ids = welcome_statuses.select { |_, s| %w[sent sending].include?(s) }.keys
      return base.none if sent_user_ids.empty?
      base.where(user_id: sent_user_ids)
    else # "all"
      base
    end
  end

  def compute_review_counts(base, welcome_statuses, awaiting_reply_conv_ids = Set.new)
    # Count memberships per review tab + detailed counts for batch action buttons
    #
    # Tab counts: to_review, awaiting_reply, skipped, sent, archived, all
    # Detail counts: queued, skipped_only, bounced, sending, failed, ungenerated
    tab_to_review = 0
    tab_awaiting_reply = 0
    tab_skipped = 0
    tab_sent = 0
    tab_archived = 0
    queued = 0       # email approved, ready to send
    skipped_only = 0 # skipped_at set (not rejected/bounced)
    bounced = 0
    sending = 0
    failed = 0
    ungenerated = 0  # no welcome email exists

    base.each do |m|
      if m.archived? || m.blocked?
        tab_archived += 1
        next
      end

      status = derive_review_status(m, welcome_statuses[m.user_id])
      case status
      when "sent"
        tab_sent += 1
      when "sending"
        tab_sent += 1
        sending += 1
      when "skipped"
        tab_skipped += 1
        skipped_only += 1
      when "rejected"
        tab_skipped += 1
      when "bounced"
        tab_skipped += 1
        bounced += 1
      when "approved"
        if m.v2? && m.outreach_conversation_id && awaiting_reply_conv_ids.include?(m.outreach_conversation_id)
          tab_awaiting_reply += 1
        else
          tab_to_review += 1
        end
        queued += 1
      when "failed"
        if m.v2? && m.outreach_conversation_id && awaiting_reply_conv_ids.include?(m.outreach_conversation_id)
          tab_awaiting_reply += 1
        else
          tab_to_review += 1
        end
        failed += 1
      when "pending"
        # Check if this is a v2 member awaiting their reply
        if m.v2? && m.outreach_conversation_id && awaiting_reply_conv_ids.include?(m.outreach_conversation_id)
          tab_awaiting_reply += 1
        else
          tab_to_review += 1
          ungenerated += 1
        end
      else # generating, generated
        # Check if this is a v2 member awaiting their reply
        if m.v2? && m.outreach_conversation_id && awaiting_reply_conv_ids.include?(m.outreach_conversation_id)
          tab_awaiting_reply += 1
        else
          tab_to_review += 1
        end
      end
    end

    {
      to_review: tab_to_review, awaiting_reply: tab_awaiting_reply,
      skipped: tab_skipped, sent: tab_sent,
      archived: tab_archived, all: base.size,
      queued: queued, skipped_only: skipped_only, bounced: bounced,
      sending: sending, failed: failed, ungenerated: ungenerated,
      send_failed: UserEmail.welcomes.where(status: "failed", failed_stage: "sending").count,
      generation_failed: UserEmail.welcomes.where(status: "failed", failed_stage: "generation").count,
      outreach_queued: UserEmail.outreach.where(status: "approved").count
    }
  end

  def serialize_for_review(membership, welcome_email, delivery_events_hash = {}, address_bounces_hash = {})
    user = membership.user
    screening = user.applicant_screening

    {
      id: membership.id,
      user: {
        id: user.id,
        name: user.name,
        email: user.email_address,
        location: membership.location,
        why_join: membership.why_join,
        civic_issues: membership.civic_issues,
        most_broken: membership.most_broken,
        influential_leader: membership.influential_leader,
        grew_up: membership.grew_up,
        civic_anger_story: membership.civic_anger_story
      },
      status: membership.status,
      membership_version: membership.membership_version,
      skipped_at: membership.skipped_at&.iso8601,
      applied_at: membership.applied_at&.iso8601,
      approved_at: membership.approved_at&.iso8601,
      approved_by: membership.approved_by ? {
        id: membership.approved_by.id,
        name: membership.approved_by.name || membership.approved_by.email_address
      } : nil,
      lifetime: membership.lifetime?,
      admin_rating: user.user_notes.any? { |n| n.rating.present? } ? user.admin_rating : nil,
      screening: screening ? {
        affinity_score: screening.affinity_score,
        affinity_reasoning: screening.affinity_reasoning,
        admin_summary: screening.admin_summary,
        recommendation: screening.recommendation,
        flags: screening.flags
      } : nil,
      memories: user.memories.active.high_confidence.order(created_at: :desc).limit(5).map { |m|
        { category: m.category, content: m.content }
      },
      social_connections: user.social_connections.map { |sc|
        { provider: sc.provider, username: sc.username, profile_url: sc.profile_url, verified: sc.verified_at.present? }
      },
      welcome_email: welcome_email ? {
        id: welcome_email.id,
        status: welcome_email.status,
        subject: welcome_email.subject,
        body: welcome_email.body,
        generated_subject: welcome_email.generated_subject,
        generated_body: welcome_email.generated_body,
        final_subject: welcome_email.final_subject,
        final_body: welcome_email.final_body,
        edited: welcome_email.edited?,
        diff: welcome_email.diff,
        generated_at: welcome_email.generated_at&.iso8601,
        approved_at: welcome_email.approved_at&.iso8601,
        sent_at: welcome_email.sent_at&.iso8601,
        error_message: welcome_email.error_message,
        sent_message_id: welcome_email.sent_message_id,
        retry_count: welcome_email.retry_count,
        delivery_events: merge_delivery_events(welcome_email, delivery_events_hash, address_bounces_hash, user)
      } : nil
    }
  end

  def merge_delivery_events(welcome_email, delivery_events_hash, address_bounces_hash, user)
    msg_events = (delivery_events_hash[welcome_email.sent_message_id] || []).map { |e|
      { event_type: e.event_type, at: e.created_at.iso8601 }
    }
    addr_events = (address_bounces_hash[user.email_address&.strip&.downcase] || []).map { |e|
      { event_type: e.event_type, at: e.created_at.iso8601 }
    }
    (msg_events + addr_events).uniq { |e| [e[:event_type], e[:at]] }
  end
end
