class AddSentimentToArticleEntityMentions < ActiveRecord::Migration[8.0]
  def up
    add_column :article_entity_mentions, :sentiment, :string
    add_column :article_entity_mentions, :intensity, :integer
    add_column :article_entity_mentions, :evidence, :text
    add_column :article_entity_mentions, :framing, :string

    add_column :article_analyses, :entity_sentiments, :jsonb
  end

  def down
    remove_column :article_entity_mentions, :sentiment
    remove_column :article_entity_mentions, :intensity
    remove_column :article_entity_mentions, :evidence
    remove_column :article_entity_mentions, :framing

    remove_column :article_analyses, :entity_sentiments
  end
end
