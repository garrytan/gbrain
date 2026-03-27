class ActionGroupsController < ApplicationController
  before_action :require_feature_enabled
  before_action :require_member

  DEFAULT_JOIN_INFO = "Once we hit critical mass in the next few days, you'll receive a text from Garry's List with info on the first meeting."

  def index
    @action_groups = ActionGroup.active.ordered
    @joined_group_ids = current_user.action_group_memberships.pluck(:action_group_id).to_set
  end

  def show
    @action_group = ActionGroup.active.find(params[:id])
    @topics = @action_group.topics.by_popularity.includes(:user)
    @is_member = current_user.action_group_memberships.exists?(action_group: @action_group)
    @voted_topic_ids = @is_member ? ActionGroupTopicVote.where(user: current_user, action_group_topic: @topics).pluck(:action_group_topic_id).to_set : Set.new
  end

  def join
    @action_group = ActionGroup.active.find(params[:id])

    if params[:phone].blank? && current_user.phone_number.blank?
      render json: { error: "Phone number is required" }, status: :unprocessable_entity
      return
    end

    current_user.phone_number = params[:phone]
    current_user.save!

    membership = current_user.action_group_memberships.find_or_initialize_by(action_group: @action_group)
    membership.reason = params[:reason]
    membership.save!

    # Notify Jamie of new joins (skip if already a member)
    if membership.previously_new_record?
      AdminMailer.action_group_join_notification(membership).deliver_later
    end

    render json: { success: true }
  rescue ActiveRecord::RecordNotUnique
    render json: { success: true }
  end

  def leave
    @action_group = ActionGroup.active.find(params[:id])
    membership = current_user.action_group_memberships.find_by(action_group: @action_group)
    membership&.destroy
    render json: { success: true }
  end

  private

  def require_feature_enabled
    unless FeatureFlag.enabled?(:show_action_groups)
      redirect_to root_path, notice: "This feature is not yet available."
    end
  end
end
