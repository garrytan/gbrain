class ActionGroupTopicsController < ApplicationController
  before_action :require_member
  before_action :set_topic, only: [:vote, :unvote]
  before_action :require_group_member, only: [:create, :vote, :unvote]

  def create
    @action_group = ActionGroup.active.find(params[:action_group_id])
    topic = @action_group.topics.build(topic_params.merge(user: current_user))

    if topic.save
      redirect_to action_group_path(@action_group), notice: "Topic added."
    else
      redirect_to action_group_path(@action_group), alert: topic.errors.full_messages.first
    end
  end

  def vote
    @topic.votes.find_or_create_by!(user: current_user)

    render json: { upvotes_count: @topic.reload.upvotes_count, voted: true }
  rescue ActiveRecord::RecordNotUnique
    render json: { upvotes_count: @topic.reload.upvotes_count, voted: true }
  end

  def unvote
    vote = @topic.votes.find_by(user: current_user)
    vote&.destroy

    render json: { upvotes_count: @topic.reload.upvotes_count, voted: false }
  end

  private

  def topic_params
    params.permit(:title, :description)
  end

  def set_topic
    @topic = ActionGroupTopic.find(params[:id])
    @action_group = @topic.action_group
  end

  def require_group_member
    group = @action_group || ActionGroup.active.find(params[:action_group_id])

    unless group.is_active
      head :not_found
      return
    end

    # IDOR fix: verify the current user is a member of THIS topic's group
    return if current_user.admin?
    unless current_user.action_group_memberships.exists?(action_group_id: group.id)
      respond_to do |format|
        format.json { render json: { error: "You must be a group member" }, status: :forbidden }
        format.html { redirect_to action_groups_path, alert: "You must join this group first." }
      end
    end
  end
end
