class Admin::XPostsController < Admin::BaseController
  def index
    x_posts = XPost.includes(:content_source, :content_bundle, :post, :x_account)
                   .order(tweeted_at: :desc)

    # Filter by processing_step
    if params[:step].present?
      x_posts = x_posts.where(processing_step: params[:step])
    end

    # Filter by worthy status
    if params[:worthy].present?
      case params[:worthy]
      when "true" then x_posts = x_posts.worthy
      when "false" then x_posts = x_posts.not_worthy
      when "nil" then x_posts = x_posts.unclear
      end
    end

    # Filter by has_post
    if params[:has_post].present?
      x_posts = params[:has_post] == "true" ? x_posts.where.not(post_id: nil) : x_posts.where(post_id: nil)
    end

    # Filter by tweet type
    case params[:tweet_type]
    when "repost" then x_posts = x_posts.where.not(reposted_id: nil)
    when "quote" then x_posts = x_posts.where.not(quoted_id: nil)
    when "reply" then x_posts = x_posts.where.not(in_reply_to_id: nil)
    when "original" then x_posts = x_posts.where(reposted_id: nil, quoted_id: nil, in_reply_to_id: nil)
    end

    @page = (params[:page] || 1).to_i
    @per_page = 30
    @total_count = x_posts.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @x_posts = x_posts.offset((@page - 1) * @per_page).limit(@per_page)

    # Stats for sidebar
    @step_counts = XPost.group(:processing_step).count
  end

  def show
    @x_post = XPost.includes(:content_source, :content_bundle, :post, :x_account).find(params[:id])
    @logs = IngestLog.where(x_post: @x_post).order(:created_at).limit(100)
    @bundle = @x_post.content_bundle
    @source = @x_post.content_source
    @media = @source&.content_media || []
    @post = @x_post.post
  end

  def reprocess
    @x_post = XPost.find(params[:id])
    @x_post.update!(processing_step: :pending, processing_error: nil, processing_attempted_at: nil)
    ProcessJob.perform_later(@x_post.id, @x_post.conversation_id || @x_post.tweet_id)
    redirect_back fallback_location: admin_x_post_path(@x_post), notice: "Reprocessing queued"
  end

  def resync
    @x_post = XPost.find(params[:id])
    bundle = @x_post.content_bundle

    unless bundle
      redirect_back fallback_location: admin_x_posts_path, alert: "XPost has no bundle to resync"
      return
    end

    BundleResyncJob.perform_later(bundle.id)
    redirect_back fallback_location: admin_x_posts_path, notice: "Bundle resync queued for XPost ##{@x_post.id}"
  end

  def reingest
    @x_post = XPost.find(params[:id])
    post = @x_post.post

    unless post
      redirect_back fallback_location: admin_x_posts_path, alert: "XPost has no post to reingest"
      return
    end

    PostReingestJob.perform_later(post.id)
    redirect_back fallback_location: admin_x_posts_path, notice: "Post reingest queued for XPost ##{@x_post.id}"
  end
end
