class CreateFiguresEntitiesMentions < ActiveRecord::Migration[8.0]
  def change
    # Canonical people mentioned in news articles ("public figures")
    create_table :figures do |t|
      t.string :name, null: false
      t.string :canonical_name, null: false
      t.string :slug, null: false
      t.string :affiliation
      t.references :person, null: true, foreign_key: true
      t.timestamps
    end
    add_index :figures, :canonical_name, unique: true
    add_index :figures, :slug, unique: true

    # Canonical organizations mentioned in news articles ("corporate entities")
    create_table :entities do |t|
      t.string :name, null: false
      t.string :canonical_name, null: false
      t.string :slug, null: false
      t.string :entity_type
      t.references :organization, null: true, foreign_key: true
      t.timestamps
    end
    add_index :entities, :canonical_name, unique: true
    add_index :entities, :slug, unique: true

    # Join: which figures appear in which article analyses
    create_table :article_figure_mentions do |t|
      t.references :article_analysis, null: false, foreign_key: true
      t.references :figure, null: false, foreign_key: true
      t.string :role
      t.timestamps
    end
    add_index :article_figure_mentions, [:article_analysis_id, :figure_id],
              unique: true, name: "idx_article_figure_uniq"

    # Join: which entities appear in which article analyses
    create_table :article_entity_mentions do |t|
      t.references :article_analysis, null: false, foreign_key: true
      t.references :entity, null: false, foreign_key: true
      t.string :role
      t.timestamps
    end
    add_index :article_entity_mentions, [:article_analysis_id, :entity_id],
              unique: true, name: "idx_article_entity_uniq"
  end
end
