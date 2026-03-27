class Admin::ActionGroupsController < Admin::BaseController
  def index
    @action_groups = ActionGroup.ordered
    @join_counts = ActionGroupMembership.group(:action_group_id).count
    @signup_counts = User.where("signup_metadata->>'action_group_id' IS NOT NULL")
      .group("signup_metadata->>'action_group_id'").count
    @pending_suggestions_count = ActionGroupSuggestion.pending.count
  end

  def show
    @action_group = ActionGroup.find(params[:id])
    @members = @action_group.action_group_memberships.includes(:user).order(created_at: :desc)
    @signup_count = User.where("signup_metadata->>'action_group_id' = ?", @action_group.id.to_s).count
    @topics = @action_group.topics.by_popularity.includes(:user)
  end

  def new
    @action_group = ActionGroup.new
  end

  def create
    @action_group = ActionGroup.new(action_group_params)

    if @action_group.save
      redirect_to admin_action_groups_path, notice: "Action group created."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit
    @action_group = ActionGroup.find(params[:id])
  end

  def update
    @action_group = ActionGroup.find(params[:id])

    if @action_group.update(action_group_params)
      redirect_to admin_action_group_path(@action_group), notice: "Action group updated."
    else
      @members = @action_group.action_group_memberships.includes(:user).order(created_at: :desc)
      @topics = @action_group.topics.by_popularity.includes(:user)
      @signup_count = User.where("signup_metadata->>'action_group_id' = ?", @action_group.id.to_s).count
      render :show, status: :unprocessable_entity
    end
  end

  def reorder
    ids = params[:ids]
    return head(:bad_request) unless ids.is_a?(Array) && ids.any?

    values = ids.each_with_index.map { |id, i| "(#{id.to_i}, #{i})" }.join(", ")
    ActionGroup.connection.execute(
      "UPDATE action_groups SET position = v.pos FROM (VALUES #{values}) AS v(id, pos) WHERE action_groups.id = v.id"
    )
    head :ok
  end

  def destroy
    @action_group = ActionGroup.find(params[:id])
    @action_group.destroy
    redirect_to admin_action_groups_path, notice: "Action group deleted."
  end

  private

  def action_group_params
    params.require(:action_group).permit(:name, :emoji, :description, :join_info, :position, :is_active)
  end
end
