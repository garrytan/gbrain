class Admin::TeamMembersController < Admin::BaseController
  def index
    @team_members = TeamMember.ordered
  end

  def new
    @team_member = TeamMember.new
  end

  def create
    @team_member = TeamMember.new(team_member_params)

    if @team_member.save
      redirect_to admin_team_members_path, notice: "Team member added successfully."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit
    @team_member = TeamMember.find(params[:id])
  end

  def update
    @team_member = TeamMember.find(params[:id])

    if @team_member.update(team_member_params)
      redirect_to admin_team_members_path, notice: "Team member updated successfully."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @team_member = TeamMember.find(params[:id])
    @team_member.destroy
    redirect_to admin_team_members_path, notice: "Team member removed."
  end

  private

  def team_member_params
    params.require(:team_member).permit(:name, :title, :bio, :display_order, :photo)
  end
end
