class Admin::ActblueWebhookEventsController < Admin::BaseController
  # Admin::BaseController grants access to any newsroom membership (editor,
  # author, contributor). Webhook events expose donor PII — raw email,
  # address, employer, phone — so we scope this inbox to system admins only.
  before_action :require_system_admin
  before_action :set_webhook_event, only: [:show, :resolve]

  # Read-only index of ActBlue webhooks. Default view is needs_attention
  # (unresolved + non-benign) so admins land on the triage queue. The
  # ?filter=all toggle shows the full audit log.
  def index
    scope = ActblueWebhookEvent.recent.includes(:event, :event_invitation)
    @filter = params[:filter].presence || "needs_attention"
    @events = case @filter
              when "needs_attention" then scope.needs_attention
              when "processed"       then scope.with_status("processed")
              when "resolved"        then scope.resolved
              else                        scope
    end.limit(200)

    @counts = {
      needs_attention: ActblueWebhookEvent.needs_attention.count,
      processed:       ActblueWebhookEvent.with_status("processed").count,
      resolved:        ActblueWebhookEvent.resolved.count,
      all:             ActblueWebhookEvent.count
    }
  end

  def show
  end

  # Admin marks an item as triaged. No automatic side effects — this just
  # empties the inbox. If a real action is required (e.g., create a user,
  # add to guest list), the admin does it separately through normal flows.
  def resolve
    @webhook_event.mark_resolved!(current_user)
    redirect_back fallback_location: admin_actblue_webhook_events_path,
                  notice: "Marked as resolved."
  end

  private

  def require_system_admin
    return if current_user&.admin?
    redirect_to admin_root_path, alert: "System admin access required."
  end

  def set_webhook_event
    @webhook_event = ActblueWebhookEvent.find(params[:id])
  end
end
