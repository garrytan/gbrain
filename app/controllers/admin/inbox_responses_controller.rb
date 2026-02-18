class Admin::InboxResponsesController < Admin::BaseController
  before_action :set_response

  def show
    render json: {
      id: @response.id,
      generated_body: @response.generated_body,
      final_body: @response.final_body,
      diff: @response.diff,
      status: @response.status
    }
  end

  def update
    @response.update!(final_body: params[:final_body])
    @response.compute_diff!
    render json: { status: "updated", diff: @response.diff }
  end

  # Queue only — marks approved but does NOT send.
  # Frontend [a] key uses this. Use send_single for immediate send.
  def approve
    apply_edits!
    @response.mark_approved!

    reply = @response.in_response_to_reply
    reply.update!(inbox_status: "approved") if reply

    render json: { status: "approved" }
  end

  # Approve + send immediately (single item "Approve & Send" button)
  def send_single
    apply_edits!
    @response.mark_approved!

    reply = @response.in_response_to_reply
    reply.update!(inbox_status: "responded") if reply

    SendResponseJob.perform_later(@response.id)
    render json: { status: "approved", sent: true }
  end

  def skip
    reply = @response.in_response_to_reply
    reply.update!(inbox_status: "skipped", admin_read_at: Time.current)

    # Reset approved response back to generated since we're skipping
    @response.update!(status: "generated", approved_at: nil) if @response.status == "approved"

    render json: { status: "skipped" }
  end

  # Reverse a skip — sets reply back to needs_review, response back to generated
  def unskip
    reply = @response.in_response_to_reply
    reply.update!(inbox_status: "needs_review")

    @response.update!(status: "generated", approved_at: nil) if @response.status == "approved"

    render json: { status: "unskipped" }
  end

  def regenerate
    reply = @response.in_response_to_reply
    @response.destroy!
    GenerateResponseJob.perform_later(reply.id)
    render json: { status: "regenerating" }
  end

  private

  def set_response
    @response = UserEmail.responses.find(params[:id])
  end

  def apply_edits!
    updates = {}
    updates[:final_body] = params[:final_body] if params[:final_body].present?
    updates[:final_subject] = params[:final_subject] if params[:final_subject].present?
    updates[:final_to] = params[:final_to] if params[:final_to].present?
    updates[:final_cc] = params[:final_cc] if params[:final_cc].present?
    updates[:final_bcc] = params[:final_bcc] if params[:final_bcc].present?
    @response.update!(updates) if updates.any?
    @response.compute_diff! if @response.edited?
  end
end
