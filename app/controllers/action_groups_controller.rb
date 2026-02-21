class ActionGroupsController < ApplicationController
  allow_unauthenticated_access only: [:index]
  before_action :require_feature_enabled
  before_action :require_member, only: [:join]

  DEFAULT_JOIN_INFO = "Once this group hits critical mass, we'll email you with info on the first meeting!"

  def index
    @action_groups = ActionGroup.active.ordered
    @joined_group_ids = current_user ? current_user.action_group_memberships.pluck(:action_group_id).to_set : Set.new
  end

  def join
    @action_group = ActionGroup.find(params[:id])
    current_user.action_group_memberships.find_or_create_by!(action_group: @action_group)

    render json: { join_info: @action_group.join_info.presence || DEFAULT_JOIN_INFO }
  rescue ActiveRecord::RecordNotUnique
    render json: { join_info: @action_group.join_info.presence || DEFAULT_JOIN_INFO }
  end

  private

  def require_feature_enabled
    unless FeatureFlag.enabled?(:show_action_groups)
      redirect_to root_path, notice: "This feature is not yet available."
    end
  end
end
