class Admin::MembershipsController < Admin::BaseController
  def index
    memberships = Membership.includes(:user).order(created_at: :desc)

    if params[:status].present?
      memberships = memberships.where(status: params[:status])
    else
      memberships = memberships.applied
    end

    @page = (params[:page] || 1).to_i
    @per_page = 20
    @total_count = memberships.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @memberships = memberships.offset((@page - 1) * @per_page).limit(@per_page)
  end

  def show
    @membership = Membership.find(params[:id])
    @block_list_matches = BlockListMatcher.check_user(@membership.user)
    @screening = @membership.user.applicant_screening
    @social_connections = @membership.user.social_connections.order(:provider, :created_at)
  end

  def approve
    @membership = Membership.find(params[:id])
    @membership.approve!
    redirect_to admin_memberships_path, notice: "Application approved. Member can now activate."
  end

  def reject
    @membership = Membership.find(params[:id])
    @membership.reject!
    redirect_to admin_memberships_path, notice: "Application rejected."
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
end
