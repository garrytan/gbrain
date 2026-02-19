class Admin::MembershipsController < Admin::BaseController
  def index
    memberships = Membership.includes(:user).order(created_at: :desc)

    if params[:status].present?
      memberships = memberships.where(status: params[:status])
    else
      memberships = memberships.applied
    end

    @pagy, @memberships = pagy(memberships, limit: 20)
  end

  def show
    @membership = Membership.find(params[:id])
    @block_list_matches = BlockListMatcher.check_user(@membership.user)
    @screening = @membership.user.applicant_screening
    @social_connections = @membership.user.social_connections.order(:provider, :created_at)
  end

  def review
    respond_to do |format|
      format.html # renders review.html.erb (React mount point)
      format.json do
        memberships = Membership.where(status: %w[applied approved])
          .includes(user: [:applicant_screening, :social_connections])
          .order(created_at: :desc)

        user_ids = memberships.map(&:user_id)
        welcome_emails = UserEmail.welcomes.where(user_id: user_ids).index_by(&:user_id)

        render json: memberships.map { |m| serialize_for_review(m, welcome_emails[m.user_id]) }
      end
    end
  end

  def approve
    @membership = Membership.find(params[:id])
    @membership.approve!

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

    respond_to do |format|
      format.html { redirect_to admin_memberships_path, notice: "Application rejected." }
      format.json { render json: { status: "rejected" } }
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
    count = welcomes.count
    welcomes.find_each do |welcome|
      WelcomeMailJob.perform_later(welcome.id)
    end
    render json: { sent: count }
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
    redirect_to admin_membership_path(@membership), notice: "Approval reverted. Application is back in the queue."
  end

  def grant_lifetime
    @membership = Membership.find(params[:id])
    @membership.grant_lifetime!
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

  def serialize_for_review(membership, welcome_email)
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
      applied_at: membership.applied_at&.iso8601,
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
        diff: welcome_email.diff
      } : nil
    }
  end
end
