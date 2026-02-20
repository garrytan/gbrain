class AddSentimentToArticleFigureMentions < ActiveRecord::Migration[8.0]
  def up
    add_column :article_figure_mentions, :sentiment, :string
    add_column :article_figure_mentions, :intensity, :integer
    add_column :article_figure_mentions, :evidence, :text
    add_column :article_figure_mentions, :framing, :string

    # Backfill from figure_sentiments JSONB on article_analyses
    ArticleFigureMention.backfill_sentiments!
  end

  def down
    remove_column :article_figure_mentions, :sentiment
    remove_column :article_figure_mentions, :intensity
    remove_column :article_figure_mentions, :evidence
    remove_column :article_figure_mentions, :framing
  end
end
