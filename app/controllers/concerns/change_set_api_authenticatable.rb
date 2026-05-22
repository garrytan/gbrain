# Bearer auth + scope gating for the ChangeSet confirm surface, shared by
# Api::ChangeSetsController (show/apply/revert/reject) and Api::UploadsController
# (the operator image upload endpoint).
#
# Auth ladder: Doorkeeper OAuth, then a per-user ApiKey (SHA-256 digest).
# NO shared-key fallback — the write path is credential-scoped. A key must
# carry `change_sets:write` to mutate, `change_sets:read` to read.
module ChangeSetApiAuthenticatable
  extend ActiveSupport::Concern

  READ_SCOPE  = "change_sets:read".freeze
  WRITE_SCOPE = "change_sets:write".freeze

  included do
    skip_before_action :authenticate_api_key!
    before_action :authenticate_change_set!
  end

  private

  def authenticate_change_set!
    raw = request.headers["Authorization"]&.sub(/^Bearer\s+/, "")
    return render_unauthorized if raw.blank?

    if (dt = Doorkeeper::AccessToken.by_token(raw)) && dt.accessible?
      @principal = User.find_by(id: dt.resource_owner_id)
      @scopes = dt.scopes.to_a
    elsif defined?(ApiKey) && (key = ApiKey.active.find_by(token_digest: Digest::SHA256.hexdigest(raw)))
      @principal = key.user
      @scopes = key.scopes_array
      touch_api_key_last_used(key)
    end

    render_unauthorized if @principal.nil? || @principal.blocked_at.present?
  end

  # Throttle the last_used_at write — a polling operator UI hits this on
  # every card refresh; an UPDATE per request is needless row contention.
  def touch_api_key_last_used(key)
    return unless key.respond_to?(:last_used_at)
    return if key.last_used_at.present? && key.last_used_at > 1.minute.ago

    key.update_column(:last_used_at, Time.current)
  end

  def require_read!  = (render_forbidden unless scope?(READ_SCOPE) || scope?(WRITE_SCOPE))
  def require_write! = (render_forbidden unless scope?(WRITE_SCOPE))

  def scope?(s) = Array(@scopes).include?(s)

  def render_forbidden
    render json: { status: "error", message: "Insufficient scope" }, status: :forbidden
  end

  def render_not_found(id = params[:id])
    render json: { status: "error", message: "change_set #{id} not found" }, status: :not_found
  end

  # Unexpected errors must NOT leak internals — a raw PG::* message carries
  # constraint names, table relationships, column names a hostile write-token
  # could harvest (Brad security audit). Log the real cause server-side keyed
  # by request id; hand the caller only that id.
  def render_internal_error(error, action)
    Rails.logger.error(
      "[change_sets##{action}] #{error.class}: #{error.message}\n" \
      "#{Array(error.backtrace).first(8).join("\n")}"
    )
    render json: { status: "error", message: "Internal error (ref: #{request.request_id})" },
           status: :unprocessable_entity
  end

  # The read-only metadata a host UI polls to drive the inline confirm card.
  def change_set_meta(cs)
    {
      status: cs.status,
      change_set_id: cs.id,
      ops_count: Array(cs.ops).size,
      destructive: cs.destructive?,
      large: cs.large?,
      requires_elevated_confirm: cs.requires_elevated_confirm?,
      confirm_token: cs.confirm_token,
      summary: cs.summary,
      preview_lines: cs.preview_lines,
      detail_lines: cs.detail_lines,
      consequence_lines: cs.consequence_lines,
      blast_radius: cs.blast_radius
    }
  end
end
