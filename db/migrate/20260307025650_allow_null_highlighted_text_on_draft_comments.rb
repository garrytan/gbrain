class AllowNullHighlightedTextOnDraftComments < ActiveRecord::Migration[8.1]
  def change
    change_column_null :draft_comments, :highlighted_text, true
    # Rollback note: if overall comments exist (highlighted_text IS NULL),
    # run: UPDATE draft_comments SET highlighted_text = '[overall]' WHERE highlighted_text IS NULL
    # before reversing this migration.
  end
end
