# Normalize Postgres version-dependent array cast syntax in structure.sql.
# activerecord-clean-db-structure handles column ordering and schema_migrations,
# but not array cast differences between PG versions:
#   PG 15.14+: ARRAY[('val'::character varying)::text, ...]
#   Older PG:  ARRAY['val'::character varying, ...]::text[]
# This hook normalizes to the simpler form after every schema dump.
Rake::Task["db:schema:dump"].enhance do
  path = Rails.root.join("db/structure.sql")
  next unless File.exist?(path)

  structure = File.read(path)
  original = structure.dup

  # Normalize double-cast array elements to single-cast form:
  #   ('val'::character varying)::text  →  'val'::character varying
  # Then the outer ARRAY[...] naturally becomes ARRAY['val'::character varying, ...]
  # which pg_dump on older PG would produce with a trailing ::text[].
  # Both forms are semantically identical to Postgres.
  structure.gsub!(
    /\(('(?:[^'\\]|\\.)*'::character varying)\)::text/,
    '\1'
  )

  File.write(path, structure) if structure != original
end

# Patch activerecord-clean-db-structure to skip databases with schema_dump: false.
# The gem iterates all database configs and tries to File.read their structure files,
# but databases like "queue" set schema_dump: false so the file never exists.
# This prepends a guard that touches missing files before the gem reads them,
# then removes them after — avoiding the Errno::ENOENT crash.
if defined?(ActiveRecordCleanDbStructure)
  Rake::Task["db:schema:dump"].enhance do
    # Clean up any empty structure files created by the pre-hook below
    Dir[Rails.root.join("db/*_structure.sql")].each do |f|
      File.delete(f) if File.size(f) == 0
    end
  end

  # This prepend block runs BEFORE the gem's enhance block
  task :_touch_missing_structure_files do
    databases = ActiveRecord::Tasks::DatabaseTasks.setup_initial_database_yaml
    ActiveRecord::Tasks::DatabaseTasks.for_each(databases) do |spec_name|
      next if spec_name == "primary"
      Rails.application.config.paths["db"].each do |path|
        filename = File.join(path, "#{spec_name}_structure.sql")
        FileUtils.touch(filename) unless File.exist?(filename)
      end
    end
  end
  Rake::Task["db:schema:dump"].enhance([:_touch_missing_structure_files])
end
