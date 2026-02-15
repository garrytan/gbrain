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

  def approve
    @response.update!(final_body: params[:final_body]) if params[:final_body].present?
    @response.compute_diff! if @response.edited?
    @response.mark_approved!

    reply = @response.in_response_to_reply
    reply.update!(inbox_status: "responded") if reply

    SendResponseJob.perform_later(@response.id)
    render json: { status: "approved" }
  end

  def skip
    reply = UserReply.find(params[:id])
    # For skip, the param id refers to the reply, not the response
    reply = @response&.in_response_to_reply || reply
    reply.update!(inbox_status: "skipped", admin_read_at: Time.current)
    render json: { status: "skipped" }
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
end
