class ActionGroupSuggestionsController < ApplicationController
  before_action :require_member

  def create
    suggestion = current_user.action_group_suggestions.build(suggestion_params)

    if suggestion.save
      AdminMailer.action_group_suggestion_notification(suggestion).deliver_later
      render json: { success: true }
    else
      render json: { error: suggestion.errors.full_messages.first }, status: :unprocessable_entity
    end
  end

  private

  def suggestion_params
    params.permit(:name, :description)
  end
end
