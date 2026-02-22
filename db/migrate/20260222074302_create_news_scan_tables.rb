class CreateNewsScanTables < ActiveRecord::Migration[8.0]
  def change
    # news_scans — one record per cron run, tracks pipeline state
    #
    # State machine:
    #   pending → searching → clustering → complete
    #                 │              │
    #                 └──── failed ──┘
    create_table :news_scans do |t|
      t.string :status, null: false, default: "pending"
      t.datetime :started_at
      t.datetime :completed_at
      t.datetime :search_completed_at
      t.datetime :cluster_completed_at
      t.integer :duration_ms
      t.text :error_message
      t.integer :channel_count, default: 0
      t.integer :article_count, default: 0
      t.integer :cluster_count, default: 0

      t.timestamps
    end

    add_index :news_scans, :status
    add_index :news_scans, :completed_at

    # news_scan_articles — individual articles found by Exa search
    create_table :news_scan_articles do |t|
      t.references :news_scan, null: false, foreign_key: true
      t.references :channel, null: false, foreign_key: true
      t.string :url, null: false
      t.string :title
      t.string :author
      t.datetime :published_date
      t.string :image_url
      t.text :exa_summary
      t.text :exa_text

      t.timestamps
    end

    add_index :news_scan_articles, [:news_scan_id, :url], unique: true
    add_index :news_scan_articles, [:url, :created_at]

    # news_scan_clusters — Sonnet-generated story clusters with editorial briefs
    create_table :news_scan_clusters do |t|
      t.references :news_scan, null: false, foreign_key: true
      t.references :channel, null: false, foreign_key: true
      t.string :headline, null: false
      t.string :angle
      t.text :why_interesting
      t.integer :worthiness_score, default: 0
      t.jsonb :article_ids, default: []
      t.jsonb :evidence_preview, default: []
      t.text :editorial_brief
      t.references :post, foreign_key: true
      t.boolean :dismissed, default: false, null: false

      t.timestamps
    end

    add_index :news_scan_clusters, [:news_scan_id, :channel_id]
    add_index :news_scan_clusters, :worthiness_score
    add_index :news_scan_clusters, :dismissed
  end
end
