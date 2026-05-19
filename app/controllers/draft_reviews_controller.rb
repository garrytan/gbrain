class DraftReviewsController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :enforce_gate

  before_action :verify_review_access

  rate_limit to: 30, within: 1.minute, only: :create_comment

  def show
    @draft_comments = @post.draft_comments.oldest_first.includes(user: { avatar_attachment: :blob })
    @overall_comments = @post.draft_comments.overall.oldest_first.includes(user: { avatar_attachment: :blob })
  end

  def create_comment
    unless authenticated?
      return render json: { error: "login_required", login_url: new_session_url }, status: :unauthorized
    end

    comment = @post.draft_comments.build(
      user: current_user,
      body: params[:body],
      highlighted_text: params[:highlighted_text],
      text_context: params[:text_context],
      paragraph_index: params[:paragraph_index]
    )

    if comment.save
      # Auto-add this user to the draft reviewer list
      ids = (@post.draft_reviewer_ids || []).map(&:to_i)
      unless ids.include?(current_user.id)
        @post.update!(draft_reviewer_ids: ids + [current_user.id])
      end

      Rails.logger.info "[DraftReview] Comment created post=#{@post.id} user=#{current_user.id} type=#{comment.overall? ? 'overall' : 'inline'}"
      render json: {
        id: comment.id,
        body: comment.body,
        highlighted_text: comment.highlighted_text,
        text_context: comment.text_context,
        paragraph_index: comment.paragraph_index,
        author_name: comment.public_author_name,
        user_id: comment.user_id,
        created_at: comment.created_at.iso8601
      }
    else
      render json: { error: "validation", messages: comment.errors.full_messages }, status: :unprocessable_entity
    end
  rescue ActiveRecord::InvalidForeignKey
    render json: { error: "not_found", message: "Post no longer available" }, status: :unprocessable_entity
  end

  def update_comment
    unless authenticated?
      return render json: { error: "login_required", login_url: new_session_url }, status: :unauthorized
    end

    comment = @post.draft_comments.find(params[:id])

    unless comment.user == current_user || current_user.admin?
      return render json: { error: "forbidden" }, status: :forbidden
    end

    if comment.update(body: params[:body])
      Rails.logger.info "[DraftReview] Comment updated id=#{comment.id} post=#{@post.id} user=#{current_user.id} type=#{comment.overall? ? 'overall' : 'inline'}"
      render json: {
        id: comment.id,
        body: comment.body,
        highlighted_text: comment.highlighted_text,
        text_context: comment.text_context,
        paragraph_index: comment.paragraph_index,
        author_name: comment.public_author_name,
        user_id: comment.user_id,
        created_at: comment.created_at.iso8601
      }
    else
      render json: { error: "validation", messages: comment.errors.full_messages }, status: :unprocessable_entity
    end
  rescue ActiveRecord::RecordNotFound
    render json: { error: "not_found" }, status: :not_found
  end

  def destroy_comment
    unless authenticated?
      return render json: { error: "login_required", login_url: new_session_url }, status: :unauthorized
    end

    comment = @post.draft_comments.find(params[:id])

    unless comment.user == current_user || current_user.admin?
      return render json: { error: "forbidden" }, status: :forbidden
    end

    comment.destroy!
    Rails.logger.info "[DraftReview] Comment deleted id=#{comment.id} post=#{@post.id} user=#{current_user.id} type=#{comment.overall? ? 'overall' : 'inline'}"
    render json: { success: true, id: comment.id }
  rescue ActiveRecord::RecordNotFound
    render json: { error: "not_found" }, status: :not_found
  end

  private

  def verify_review_access
    payload = Post.verify_review_token(params[:token])

    unless payload
      Rails.logger.info "[DraftReview] Invalid/expired token ip=#{request.remote_ip}"
      respond_to do |format|
        format.html { render "draft_reviews/error", locals: { message: "This review link has expired or is invalid." }, status: :unprocessable_entity, layout: "application" }
        format.json { render json: { error: "expired" }, status: :unprocessable_entity }
      end
      return
    end

    @post = Post.find_by(id: payload[:post_id])
    @token = params[:token]

    if @post.nil?
      Rails.logger.info "[DraftReview] Post not found post_id=#{payload[:post_id]} ip=#{request.remote_ip}"
      respond_to do |format|
        format.html { render "draft_reviews/error", locals: { message: "This post is no longer available for review." }, status: :not_found, layout: "application" }
        format.json { render json: { error: "not_found" }, status: :not_found }
      end
      return
    elsif @post.published? || @post.hidden?
      Rails.logger.info "[DraftReview] Post viewable, redirecting post=#{@post.id} status=#{@post.status} ip=#{request.remote_ip}"
      public_url = post_url(@post, host: @post.newsroom.outlet.host, from_review: 1)
      respond_to do |format|
        format.html { redirect_to public_url, allow_other_host: true }
        format.json { render json: { error: "published", post_url: public_url }, status: :gone }
      end
      return
    elsif !@post.draft?
      Rails.logger.info "[DraftReview] Post not draft post_id=#{@post.id} status=#{@post.status} ip=#{request.remote_ip}"
      respond_to do |format|
        format.html { render "draft_reviews/error", locals: { message: "This post is no longer accepting review comments." }, status: :not_found, layout: "application" }
        format.json { render json: { error: "not_found" }, status: :not_found }
      end
      return
    end

    Rails.logger.info "[DraftReview] Accessed post=#{@post.id} user=#{current_user&.id || 'anon'} ip=#{request.remote_ip}"
  end
end
