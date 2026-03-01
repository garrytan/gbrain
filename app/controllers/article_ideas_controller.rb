class ArticleIdeasController < ApplicationController
  before_action :require_authentication
  before_action :require_member

  def new
    @article_idea = ArticleIdea.new
  end

  def create
    @article_idea = current_user.article_ideas.new(article_idea_params)

    if @article_idea.save
      @article_idea.update!(status: "enriching")
      ArticleIdeaEnrichmentJob.perform_later(@article_idea.id)
      redirect_to article_idea_path(@article_idea), notice: "Your article idea has been submitted! We're finding relevant sources now."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def show
    @article_idea = if current_user.admin?
      ArticleIdea.find(params[:id])
    else
      current_user.article_ideas.find(params[:id])
    end
  end

  private

  def article_idea_params
    params.require(:article_idea).permit(:body)
  end
end
