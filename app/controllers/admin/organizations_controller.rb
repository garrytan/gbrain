class Admin::OrganizationsController < Admin::BaseController
  before_action :set_organization, only: %i[show edit update destroy]

  def index
    @organizations = Organization.order(:name)

    # Filter by affinity
    case params[:affinity]
    when "allies"
      @organizations = @organizations.allies
    when "opposition"
      @organizations = @organizations.opposition
    end

    # Filter by region
    if params[:region].present?
      @organizations = @organizations.in_region(params[:region])
    end

    # Filter by type
    if params[:group_type].present?
      @organizations = @organizations.by_type(params[:group_type])
    end

    # Filter by active status
    case params[:active]
    when "true"
      @organizations = @organizations.active
    when "false"
      @organizations = @organizations.where(active: false)
    end
  end

  def show
    @interested_users_count = @organization.interested_users.count
    @matches_count = @organization.user_organization_matches.count
  end

  def new
    @organization = Organization.new(gl_affinity_score: 0, active: true)
  end

  def create
    @organization = Organization.new(organization_params)

    if @organization.save
      redirect_to admin_organization_path(@organization), notice: "Organization created successfully."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit
  end

  def update
    if @organization.update(organization_params)
      redirect_to admin_organization_path(@organization), notice: "Organization updated successfully."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @organization.destroy
    redirect_to admin_organizations_path, notice: "Organization deleted."
  end

  private

  def set_organization
    @organization = Organization.find(params[:id])
  end

  def organization_params
    params.require(:organization).permit(
      :name, :slug, :description, :mission_statement,
      :website_url, :membership_url, :region, :group_type,
      :gl_affinity_score, :active, core_issues: []
    )
  end
end
