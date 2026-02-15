class CommentsController < ApplicationController
  before_action :set_post
  before_action :require_verified_member, only: [:create]

  def create
    @comment = @post.comments.build(comment_params)
    @comment.user = current_user

    if @comment.save
      respond_to do |format|
        format.turbo_stream
        format.html { redirect_to post_path(@post), notice: "Comment added successfully." }
      end
    else
      respond_to do |format|
        format.turbo_stream { render turbo_stream: turbo_stream.replace("comment_form", partial: "comments/form", locals: { post: @post, comment: @comment }) }
        format.html { redirect_to post_path(@post), alert: @comment.errors.full_messages.join(", ") }
      end
    end
  end

  def destroy
    @comment = @post.comments.find(params[:id])

    unless @comment.user == current_user || current_user&.admin?
      redirect_to post_path(@post), alert: "You can only delete your own comments."
      return
    end

    @comment.destroy

    respond_to do |format|
      format.turbo_stream
      format.html { redirect_to post_path(@post), notice: "Comment deleted." }
    end
  end

  private

  def set_post
    @post = Post.find_by_slug(params[:post_id])
    raise ActiveRecord::RecordNotFound unless @post&.published?
  end

  def comment_params
    params.require(:comment).permit(:body, :parent_id)
  end
end
