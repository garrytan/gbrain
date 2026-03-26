class Admin::ActionGroupSuggestionsController < Admin::BaseController
  def index
    @suggestions = ActionGroupSuggestion.includes(:user).recent
  end

  def approve
    suggestion = ActionGroupSuggestion.find(params[:id])
    next_position = (ActionGroup.maximum(:position) || 0) + 1

    ActiveRecord::Base.transaction do
      ActionGroup.create!(
        name: suggestion.name,
        description: suggestion.description,
        is_active: true,
        position: next_position
      )
      suggestion.update!(status: "approved")
    end

    redirect_to admin_action_group_suggestions_path, notice: "Group '#{suggestion.name}' created and suggestion approved."
  rescue ActiveRecord::RecordInvalid => e
    redirect_to admin_action_group_suggestions_path, alert: e.message
  end

  def reject
    suggestion = ActionGroupSuggestion.find(params[:id])
    suggestion.update!(status: "rejected")
    redirect_to admin_action_group_suggestions_path, notice: "Suggestion rejected."
  end
end
