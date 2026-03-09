# frozen_string_literal: true

# Voice extraction bundles don't have a root content source (they collect
# writing samples instead). Make the FK nullable at the DB level.
class MakeContentBundleRootSourceOptional < ActiveRecord::Migration[8.0]
  def change
    change_column_null :content_bundles, :root_content_source_id, true
  end
end
