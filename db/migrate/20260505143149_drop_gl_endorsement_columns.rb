# Drops the GL endorsement system from candidacies + candidates.
#
# All readers are removed in the same PR (admin views, public views,
# chat tools, prompt concerns, controller actions). The endorser-org
# system replaces it: voter-guide partner endorsements live in
# candidacies.endorsements jsonb, surfaced as chips in the new layout.
class DropGlEndorsementColumns < ActiveRecord::Migration[8.0]
  def up
    remove_column :candidacies, :gl_endorsement
    remove_column :candidacies, :gl_reasoning
    remove_column :candidates,  :gl_endorsement
    remove_column :candidates,  :endorsement_reasoning
  end

  def down
    add_column :candidacies, :gl_endorsement, :integer
    add_column :candidacies, :gl_reasoning,   :text
    add_column :candidates,  :gl_endorsement, :integer
    add_column :candidates,  :endorsement_reasoning, :text
  end
end
