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

  def grant_lifetime
    @membership = Membership.find(params[:id])
    @membership.grant_lifetime!
    redirect_to admin_membership_path(@membership), notice: "Lifetime membership granted."
  end
end
