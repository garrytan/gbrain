class CommentsController < ApplicationController
  before_action :require_outlet_comments, only: [:create, :destroy]
  before_action :set_post, except: [:unsubscribe_page, :unsubscribe]
  before_action :require_member, only: [:create]
  allow_unauthenticated_access only: [:unsubscribe_page, :unsubscribe]
  skip_before_action :enforce_gate, only: [:unsubscribe_page, :unsubscribe]
  skip_before_action :verify_authenticity_token, only: [:unsubscribe]

  def create
    @comment = @post.comments.build(comment_params)
    @comment.user = current_user

    if @comment.save
      handle_subscription(current_user, @post)

      respond_to do |format|
        format.turbo_stream
        format.html { redirect_to post_path(@post), notice: "Comment added successfully." }
      end
    else
      respond_to do |format|
        format.turbo_stream { render turbo_stream: turbo_stream.replace("comment_form", partial: "comments/form", locals: { post: @post, comment: @comment, subscribed: current_user.comment_notifications }) }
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

  # GET /comments/unsubscribe/:token
  # Static landing page — safe for bot crawls (no side effects on GET)
  def unsubscribe_page
    @token = params[:token]
    payload = verify_unsubscribe_token(@token)
    @post = payload ? Post.find_by(id: payload[:post_id]) : nil
    render :unsubscribe, layout: "application"
  end

  # POST /comments/unsubscribe/:token
  # Actual unsubscribe — requires JS button click (bot-safe)
  def unsubscribe
    payload = verify_unsubscribe_token(params[:token])

    unless payload
      render json: { error: "Invalid or expired link" }, status: :unprocessable_entity
      return
    end

    user = User.find_by(id: payload[:user_id])
    post = Post.find_by(id: payload[:post_id])

    unless user && post
      render json: { error: "Invalid link" }, status: :unprocessable_entity
      return
    end

    CommentSubscription.find_by(user: user, post: post)&.destroy
    user.update(comment_notifications: false)

    render json: { success: true }
  end

  private

  # Outlets opt out of comments by setting `comments` to nil. Without this
  # guard, a malicious POST against an RA-hosted post would still create
  # a Comment row even though the UI never renders.
  def require_outlet_comments
    head :not_found unless Current.outlet&.comments
  end

  def set_post
    @post = Post.find_by_slug(params[:post_id])
    raise ActiveRecord::RecordNotFound unless @post&.published?
  end

  def handle_subscription(user, post)
    if params[:subscribe_to_replies] == "1"
      CommentSubscription.find_or_create_by(user: user, post: post)
      user.update(comment_notifications: true)
    else
      CommentSubscription.find_by(user: user, post: post)&.destroy
      user.update(comment_notifications: false)
    end
  end

  def comment_params
    params.require(:comment).permit(:body, :parent_id)
  end

  def verify_unsubscribe_token(token)
    data = Rails.application.message_verifier("comment_unsubscribe").verify(token)
    # Handle both string and symbol keys
    { user_id: data["user_id"] || data[:user_id], post_id: data["post_id"] || data[:post_id] }
  rescue ActiveSupport::MessageVerifier::InvalidSignature
    nil
  end
end
