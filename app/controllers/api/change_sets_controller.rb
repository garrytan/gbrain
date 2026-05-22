# Confirm surface for the ChangeSet edit bridge.
#
# The brain can only PROPOSE (over MCP). The only path that WRITES is an
# operator clicking Confirm in a host UI, which calls these endpoints
# server-side. Auth + scope gating is the shared ChangeSetApiAuthenticatable
# concern (Doorkeeper OAuth or a per-user ApiKey — NOT the shared tools_key).
#
# Audit identity is the AUTHENTICATED KEY, not a request field: `applied_by`
# is the key's user. There is no `actor_email` body parameter (Brad review).
#
# apply/revert/reject are idempotent: re-issuing a transition that has
# already happened returns 200 with the current state, not a 422.
class Api::ChangeSetsController < Api::BaseController
  include ChangeSetApiAuthenticatable

  before_action :require_read!, only: :show
  before_action :require_write!, only: %i[apply revert reject]

  # Read-only metadata the operator UI polls to drive the inline card.
  def show
    cs = ChangeSet.find_by(id: params[:id])
    return render_not_found unless cs

    render json: change_set_meta(cs)
  rescue => e
    render_internal_error(e, :show)
  end

  def reject
    cs = ChangeSet.find_by(id: params[:id])
    return render_not_found unless cs

    # Idempotent: already rejected → no-op 200.
    return render(json: { status: "rejected", change_set_id: cs.id }) if cs.status == "rejected"
    unless cs.status == "proposed"
      return render json: { status: "error", message: "change_set #{cs.id} is #{cs.status}, not proposed" },
                    status: :unprocessable_entity
    end

    cs.reject!
    render json: { status: "rejected", change_set_id: cs.id }
  rescue => e
    render_internal_error(e, :reject)
  end

  def apply
    cs = ChangeSet.find_by(id: params[:id])
    return render_not_found unless cs

    # Idempotent: already applied → return current state, 200 (handles a
    # double-clicked Confirm without making the caller defend against it).
    return render(json: applied_body(cs)) if cs.status == "applied"
    unless cs.status == "proposed"
      return render json: { status: "error", message: "change_set #{cs.id} is #{cs.status}, not proposed" },
                    status: :unprocessable_entity
    end

    cs.apply!(operator: @principal,
              allow_force: ActiveModel::Type::Boolean.new.cast(params[:force]))
    render json: applied_body(cs)
  rescue ActiveRecord::StaleObjectError
    render json: { status: "error", message: "A row changed since this was proposed. Re-propose against current data." },
           status: :conflict
  rescue ChangeSetOpExecutor::BlastRadiusExceeded,
         ChangeSetOpExecutor::NotEditable,
         ChangeSetOpExecutor::NotPermitted => e
    # These are caller-actionable: the message is about the proposal, not
    # internal schema, so it's safe to surface verbatim.
    render json: { status: "error", message: e.message }, status: :unprocessable_entity
  rescue => e
    render_internal_error(e, :apply)
  end

  def revert
    cs = ChangeSet.find_by(id: params[:id])
    return render_not_found unless cs

    # Idempotent: already reverted → no-op 200.
    return render(json: { status: "reverted", change_set_id: cs.id }) if cs.status == "reverted"
    unless cs.status == "applied"
      return render json: { status: "error", message: "change_set #{cs.id} is #{cs.status}, not applied" },
                    status: :unprocessable_entity
    end

    cs.revert!(operator: @principal)
    render json: { status: "reverted", change_set_id: cs.id }
  rescue => e
    render_internal_error(e, :revert)
  end

  private

  def applied_body(cs)
    { status: "applied", change_set_id: cs.id, blast_radius: cs.blast_radius, summary: cs.summary }
  end
end
