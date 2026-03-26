class Admin::ActionGroupTopicsController < Admin::BaseController
  def destroy
    topic = ActionGroupTopic.find(params[:id])
    action_group = topic.action_group
    topic.destroy
    redirect_to admin_action_group_path(action_group), notice: "Topic deleted."
  end
end
