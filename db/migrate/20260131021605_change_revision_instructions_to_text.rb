class ChangeRevisionInstructionsToText < ActiveRecord::Migration[8.1]
  def up
    # Add a temporary text column
    add_column :posts, :revision_instructions_text, :text

    # Copy and convert data
    execute <<-SQL
      UPDATE posts
      SET revision_instructions_text = CASE
        WHEN revision_instructions = '[]'::jsonb THEN NULL
        WHEN revision_instructions IS NULL THEN NULL
        WHEN jsonb_typeof(revision_instructions) = 'array' THEN
          array_to_string(ARRAY(SELECT jsonb_array_elements_text(revision_instructions)), E'\n')
        ELSE revision_instructions #>> '{}'
      END
    SQL

    # Remove old column and rename new one
    remove_column :posts, :revision_instructions
    rename_column :posts, :revision_instructions_text, :revision_instructions
  end

  def down
    # Add back JSONB column
    add_column :posts, :revision_instructions_jsonb, :jsonb, default: []

    # Convert text back to array (split by newlines)
    execute <<-SQL
      UPDATE posts
      SET revision_instructions_jsonb = CASE
        WHEN revision_instructions IS NULL THEN '[]'::jsonb
        WHEN revision_instructions = '' THEN '[]'::jsonb
        ELSE to_jsonb(string_to_array(revision_instructions, E'\n'))
      END
    SQL

    remove_column :posts, :revision_instructions
    rename_column :posts, :revision_instructions_jsonb, :revision_instructions
  end
end
