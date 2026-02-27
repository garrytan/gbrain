class Admin::CommentsController < Admin::BaseController
  include ActionView::RecordIdentifier  # For dom_id helper

  before_action :set_comment, only: [:hide, :unhide, :approve, :reject]

  def index
    comments = Comment.pending_approval.includes(:user, :post).order(created_at: :asc)
    @pagy, @comments = pagy(comments, limit: 20)
  end

  def hide
    @comment.hide!(by: current_user)
    AdminAuditEvent.log!(action: "hide_comment", target: @comment.user, metadata: {
      comment_id: @comment.id, post_id: @comment.post_id, body_preview: @comment.body.truncate(100)
    })

    respond_to do |format|
      format.turbo_stream {
        render turbo_stream: turbo_stream.replace(dom_id(@comment), partial: "comments/comment", locals: { comment: @comment, post: @comment.post })
      }
      format.html { redirect_back fallback_location: post_path(@comment.post), notice: "Comment hidden." }
    end
  end

  def unhide
    @comment.unhide!(by: current_user)
    AdminAuditEvent.log!(action: "unhide_comment", target: @comment.user, metadata: {
      comment_id: @comment.id, post_id: @comment.post_id
    })

    respond_to do |format|
      format.turbo_stream {
        render turbo_stream: turbo_stream.replace(dom_id(@comment), partial: "comments/comment", locals: { comment: @comment, post: @comment.post })
      }
      format.html { redirect_back fallback_location: post_path(@comment.post), notice: "Comment visible again." }
    end
  end

  def approve
    @comment.approve!(by: current_user)
    AdminAuditEvent.log!(action: "approve_comment", target: @comment.user, metadata: {
      comment_id: @comment.id, post_id: @comment.post_id
    })
    ProcessCommentJob.perform_later(@comment.id)

    respond_to do |format|
      format.turbo_stream {
        render turbo_stream: turbo_stream.replace(dom_id(@comment), partial: "comments/comment", locals: { comment: @comment, post: @comment.post })
      }
      format.html { redirect_back fallback_location: admin_comments_path, notice: "Comment approved." }
    end
  end

  def reject
    @comment.reject!(by: current_user)
    AdminAuditEvent.log!(action: "reject_comment", target: @comment.user, metadata: {
      comment_id: @comment.id, post_id: @comment.post_id, body_preview: @comment.body.truncate(100)
    })

    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.remove(dom_id(@comment)) }
      format.html { redirect_back fallback_location: admin_comments_path, notice: "Comment rejected." }
    end
  end

  private

  def set_comment
    @comment = Comment.find(params[:id])
  end
end
