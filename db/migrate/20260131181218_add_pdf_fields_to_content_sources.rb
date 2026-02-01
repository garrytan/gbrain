class AddPdfFieldsToContentSources < ActiveRecord::Migration[8.1]
  def change
    # PDF-specific fields for ContentSource
    add_column :content_sources, :pdf_page_count, :integer
    add_column :content_sources, :pdf_extraction_method, :string  # text, ocr, hybrid
    add_column :content_sources, :generated_summary, :text
    add_column :content_sources, :word_count, :integer
    add_column :content_sources, :extraction_status, :string, default: "pending"

    # Create pdf_hosted_files table for S3 storage with deduplication
    create_table :pdf_hosted_files do |t|
      t.string :content_hash, null: false
      t.string :source_url, null: false
      t.string :s3_key, null: false
      t.integer :file_size
      t.integer :page_count

      t.timestamps
    end

    add_index :pdf_hosted_files, :content_hash, unique: true
    add_index :pdf_hosted_files, :s3_key, unique: true
    add_index :pdf_hosted_files, :source_url

    # Link content_sources to their hosted PDF
    add_reference :content_sources, :pdf_hosted_file, foreign_key: true, null: true
  end
end
