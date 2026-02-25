class Admin::AuditEventsController < Admin::BaseController
  def index
    events = AdminAuditEvent.includes(:admin_user, :target_user).order(created_at: :desc)

    events = events.where(action: params[:action_type]) if params[:action_type].present?
    events = events.where("admin_user_id = :id OR target_user_id = :id", id: params[:user_id]) if params[:user_id].present?

    @filter_user = User.find_by(id: params[:user_id]) if params[:user_id].present?
    @pagy, @audit_events = pagy(events, limit: 50)
    @action_types = AdminAuditEvent.distinct.pluck(:action).sort
  end
end
