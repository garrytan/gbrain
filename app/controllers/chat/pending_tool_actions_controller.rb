module Chat
  class PendingToolActionsController < ApplicationController
    before_action :require_member
    before_action :set_action

    # POST /chat/pending_tool_actions/:id/confirm
    # Any admin can confirm any pending action (cross-admin confirmation is by design).
    def confirm
      return head :forbidden unless current_user.admin?
      return render_expired if @action.expired?
      return render_already_handled unless @action.pending?

      @action.confirm!(confirmed_by: current_user)

      respond_to do |format|
        format.turbo_stream do
          render turbo_stream: turbo_stream.replace(
            "pending_action_#{@action.id}",
            partial: "chat/messages/pending_action_result",
            locals: { action: @action }
          )
        end
        format.html { redirect_back fallback_location: chat_conversation_path(@action.chat_conversation) }
      end
    rescue ActiveRecord::StaleObjectError, RuntimeError, PendingToolActionExecutor::UnknownToolError
      # StaleObjectError: optimistic lock collision (double-click)
      # RuntimeError: "Action is not confirmable" (lost pessimistic lock race)
      # UnknownToolError: no executor registered for this tool_name
      @action.reload
      render_already_handled
    end

    # POST /chat/pending_tool_actions/:id/reject
    def reject
      return head :forbidden unless current_user.admin?
      return render_expired if @action.expired?
      return render_already_handled unless @action.pending?

      @action.reject!

      respond_to do |format|
        format.turbo_stream do
          render turbo_stream: turbo_stream.replace(
            "pending_action_#{@action.id}",
            partial: "chat/messages/pending_action_result",
            locals: { action: @action }
          )
        end
        format.html { redirect_back fallback_location: chat_conversation_path(@action.chat_conversation) }
      end
    rescue ActiveRecord::StaleObjectError, RuntimeError
      @action.reload
      render_already_handled
    end

    private

    def set_action
      @action = PendingToolAction.find(params[:id])
    end

    def render_expired
      @action.update!(status: "expired") if @action.pending?
    rescue ActiveRecord::StaleObjectError
      @action.reload
    ensure
      respond_to do |format|
        format.turbo_stream do
          render turbo_stream: turbo_stream.replace(
            "pending_action_#{@action.id}",
            partial: "chat/messages/pending_action_result",
            locals: { action: @action }
          )
        end
        format.html { redirect_back fallback_location: chat_conversation_path(@action.chat_conversation), alert: "This action has expired." }
      end
    end

    def render_already_handled
      respond_to do |format|
        format.turbo_stream do
          render turbo_stream: turbo_stream.replace(
            "pending_action_#{@action.id}",
            partial: "chat/messages/pending_action_result",
            locals: { action: @action }
          )
        end
        format.html { redirect_back fallback_location: chat_conversation_path(@action.chat_conversation) }
      end
    end
  end
end
