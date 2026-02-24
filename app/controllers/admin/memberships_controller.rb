class Admin::MembershipsController < Admin::BaseController
  def index
    memberships = Membership.includes(user: :applicant_screening).order(created_at: :desc)

    if params[:status].present?
      memberships = memberships.where(status: params[:status])
    else
      memberships = memberships.applied
    end

    @pagy, @memberships = pagy(memberships, limit: 20)
  end

  def show
    @membership = Membership.includes(:approved_by).find(params[:id])
    @block_list_matches = BlockListMatcher.check_user(@membership.user)
    @screening = @membership.user.applicant_screening
    @social_connections = @membership.user.social_connections.order(:provider, :created_at)
  end

  def review
    respond_to do |format|
      format.html # renders review.html.erb (React mount point)
      format.json do
        memberships = Membership.where(status: %w[ applied approved ])
          .includes(user: [:applicant_screening, :social_connections], approved_by: [])
          .order(created_at: :desc)

        user_ids = memberships.map(&:user_id)
        welcome_emails = UserEmail.welcomes.where(user_id: user_ids).index_by(&:user_id)

        # Batch preload delivery events (1 query, not N+1)
        sent_message_ids = welcome_emails.values.compact.filter_map(&:sent_message_id)
        delivery_events = if sent_message_ids.any?
          EmailEvent.where(resend_email_id: sent_message_ids)
            .order(:created_at)
            .group_by(&:resend_email_id)
        else
          {}
        end

        # Batch 2: address-level bounces for all users (1 query)
        addresses = memberships.map { |m| m.user.email_address&.strip&.downcase }.compact
        address_bounces = if addresses.any?
          EmailEvent.where(email_address: addresses, event_type: %w[bounced complained])
            .order(:created_at)
            .group_by { |e| e.email_address.strip.downcase }
        else
          {}
        end

        render json: memberships.map { |m| serialize_for_review(m, welcome_emails[m.user_id], delivery_events, address_bounces) }
      end
    end
  end

  def approve
    @membership = Membership.find(params[:id])
    @membership.approve!(approved_by: current_user)
    AdminAuditEvent.log!(action: "approve_membership", target: @membership)

    if params[:send_welcome] || params[:queue_welcome]
      # Use explicit welcome_email_id when provided (prevents cross-person bugs from stale UI state).
      # Falls back to .last for backward compatibility with non-React callers.
      welcome = if params[:welcome_email_id].present?
        @membership.user.welcome_emails.find_by(id: params[:welcome_email_id])
      else
        @membership.user.welcome_emails.last
      end

      # Ownership check: the welcome email must belong to this membership's user.
      # Scoping via @membership.user.welcome_emails already enforces this, but log if
      # the client sent an ID that didn't match (indicates a client-side bug).
      if params[:welcome_email_id].present? && welcome.nil?
        Rails.logger.error "[MembershipsController#approve] BLOCKED: welcome_email_id=#{params[:welcome_email_id]} not found for user #{@membership.user_id}. Possible cross-person contamination."
        respond_to do |format|
          format.html { redirect_to admin_membership_path(@membership), alert: "Welcome email not found for this applicant." }
          format.json { render json: { error: "Welcome email #{params[:welcome_email_id]} does not belong to this applicant" }, status: :unprocessable_entity }
        end
        return
      end

      if welcome && welcome.status == "generated"
        # Save edits if provided
        if params[:final_body].present?
          # Safety check: reject final_body if it doesn't contain the user's first name.
          # Prevents stale-closure bug where one applicant's email body gets sent to another.
          first_name = @membership.user.first_name
          unless params[:final_body].include?(first_name)
            Rails.logger.error "[MembershipsController#approve] BLOCKED: final_body does not contain '#{first_name}' for user #{@membership.user_id}. Likely cross-person contamination."
            respond_to do |format|
              format.html { redirect_to admin_membership_path(@membership), alert: "Welcome email body doesn't match this applicant. Please regenerate." }
              format.json { render json: { error: "Email body mismatch — does not contain applicant name '#{first_name}'" }, status: :unprocessable_entity }
            end
            return
          end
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
    end

    respond_to do |format|
      format.html { redirect_to admin_memberships_path, notice: "Application approved. Member can now activate." }
      format.json { render json: { status: "approved" } }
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
    memberships = Membership.applied.includes(:user)
    user_ids = memberships.map(&:user_id)
    existing_user_ids = UserEmail.welcomes.where(user_id: user_ids).pluck(:user_id)
    missing = memberships.reject { |m| existing_user_ids.include?(m.user_id) }

    missing.each do |m|
      UserEmail.create!(user: m.user, email_type: "welcome", status: "generating")
      WelcomeEmailGenerationJob.perform_later(m.user_id)
    end
    render json: { queued: missing.size }
  end

  def send_queued_welcomes
    welcomes = UserEmail.welcomes.where(status: "approved")
    results = ResendBatchSender.new.send_batch!(welcomes,
      mailer_method: ->(email) { UserMailer.welcome(email) }
    )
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

  def save_welcome_edits
    membership = Membership.find(params[:id])
    welcome = membership.user.welcome_emails.find(params[:welcome_email_id])
    welcome.update!(final_subject: params[:final_subject], final_body: params[:final_body])
    welcome.compute_diff!
    render json: { saved: true, edited: welcome.edited? }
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

  private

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
      skipped_at: membership.skipped_at&.iso8601,
      applied_at: membership.applied_at&.iso8601,
      approved_at: membership.approved_at&.iso8601,
      approved_by: membership.approved_by ? {
        id: membership.approved_by.id,
        name: membership.approved_by.name || membership.approved_by.email_address
      } : nil,
      lifetime: membership.lifetime?,
      screening: screening ? {
        affinity_score: screening.affinity_score,
        affinity_reasoning: screening.affinity_reasoning,
        admin_summary: screening.admin_summary,
        recommendation: screening.recommendation,
        flags: screening.flags
      } : nil,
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
