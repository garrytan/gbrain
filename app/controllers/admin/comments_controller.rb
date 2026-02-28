class Admin::CommentsController < Admin::BaseController
  include ActionView::RecordIdentifier
  after_action :bust_nav_cache, only: %i[approve reject hide unhide]

  before_action :set_comment, only: %i[approve hide unhide reject]

  def index
    comments = Comment.includes(:user, :post, :moderated_by).order(created_at: :desc)

    case params[:filter]
    when "visible"
      comments = comments.visible
    when "moderated"
      comments = comments.from_moderated_users
    when "pending"
      comments = comments.pending_approval
    when "hidden"
      comments = comments.hidden_by_admin
    end

    @pagy, @comments = pagy(comments, limit: 25)
  end

  def approve
    @comment.approve!(by: current_user)
    AdminAuditEvent.log!(action: "approve_comment", target: @comment.user, metadata: {
      comment_id: @comment.id, post_id: @comment.post_id
    })
    Comment.notify_subscribers(@comment)

    respond_to do |format|
      format.turbo_stream {
        render turbo_stream: turbo_stream.replace(dom_id(@comment), partial: "comments/comment", locals: { comment: @comment, post: @comment.post })
      }
      format.html { redirect_back fallback_location: admin_comments_path(filter: "pending"), notice: "Comment approved." }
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

  def hide
    @comment.hide!(by: current_user)
    AdminAuditEvent.log!(action: "hide_comment", target: @comment.user, metadata: {
      comment_id: @comment.id, post_id: @comment.post_id, body_preview: @comment.body.truncate(100)
    })

    respond_to do |format|
      format.turbo_stream {
        render turbo_stream: turbo_stream.replace(dom_id(@comment), partial: "comments/comment", locals: { comment: @comment, post: @comment.post })
      }
      format.html { redirect_back fallback_location: admin_comments_path, notice: "Comment hidden." }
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
      format.html { redirect_back fallback_location: admin_comments_path, notice: "Comment visible again." }
    end
  end

  private

  def set_comment
    @comment = Comment.find(params[:id])
  end
end
