class Admin::PostsController < Admin::BaseController
  def index
    posts = Post.includes(:author).order(created_at: :desc)
    @page = (params[:page] || 1).to_i
    @per_page = 20
    @total_count = posts.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @posts = posts.offset((@page - 1) * @per_page).limit(@per_page)
  end

  def show
    @post = Post.find(params[:id])
  end

  def new
    @post = Post.new
  end

  def create
    @post = Post.new(post_params)
    @post.author = current_user

    if @post.save
      redirect_to admin_post_path(@post), notice: "Post created successfully."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit
    @post = Post.find(params[:id])
  end

  def update
    @post = Post.find(params[:id])

    if @post.update(post_params)
      redirect_to admin_post_path(@post), notice: "Post updated successfully."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @post = Post.find(params[:id])
    @post.destroy
    redirect_to admin_posts_path, notice: "Post deleted successfully."
  end

  private

  def post_params
    params.require(:post).permit(:title, :subtitle, :slug, :category, :content, :visibility, :status, :featured_image, :image_caption, :published_at)
  end
end
