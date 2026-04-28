class ValidateContentBundlesNewsroomFk < ActiveRecord::Migration[8.0]
  # Companion to 20260427140645. The FK was added with validate: false to
  # avoid an ACCESS EXCLUSIVE lock; this migration runs the row-by-row
  # validation as a SHARE-lock operation (does not block writes), after
  # 20260427140700 has populated newsroom_id for every bundle.
  #
  # validate_foreign_key is a no-op for an already-valid FK, so this is
  # safe to apply to any environment.

  def up
    validate_foreign_key :content_bundles, :newsrooms
  end

  def down
    # No-op — un-validating a FK isn't a meaningful rollback.
  end
end
