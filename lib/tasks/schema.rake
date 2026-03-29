namespace :schema do
  desc "Generate docs/schema/*.md from model annotations + Rails introspection"
  task scaffold: :environment do
    generator = SchemaScaffoldGenerator.new
    generator.generate!
  end
end
