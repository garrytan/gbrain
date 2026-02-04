# Prevent accidentally loading fixtures into development database
# This happened when RAILS_ENV=test was placed at the END of a command (as an argument)
# instead of the BEGINNING (as an environment variable)

if Rails.env.development?
  module FixtureSafetyGuard
    def create_fixtures(*)
      raise <<~ERROR
        BLOCKED: Attempted to load fixtures into DEVELOPMENT database!

        This would destroy your development data. If you meant to load fixtures
        into the test database, use:

          RAILS_ENV=test bin/rails runner "..."

        NOT:

          bin/rails runner "..." RAILS_ENV=test  # WRONG - this doesn't set the env!

        If you really need to reset dev data, use: bin/rails db:seed
      ERROR
    end
  end

  ActiveRecord::FixtureSet.singleton_class.prepend(FixtureSafetyGuard)
end
