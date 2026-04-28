class SeedNewsroomDefaultAuthorsAndEditorialFocus < ActiveRecord::Migration[8.0]
  # Schema E seed: populate default_author_id and editorial_focus for both
  # newsrooms.
  #
  # GL: default_author = Garry; editorial_focus ported from the existing
  # PostWorthinessEvaluator prompt (`app/services/post_worthiness_evaluator.rb`).
  # The eval is unchanged in this commit (Code F handles the eval refactor) —
  # this seed is the data side of that refactor.
  #
  # RA: default_author = null (will be set when RA's editor is decided).
  # When null, voice resolution falls back to User.garry_tan via
  # VoicePromptConcern. editorial_focus is a minimal placeholder.

  # Uses raw SQL UPDATE rather than ActiveRecord update! — when the seed runs
  # in the same `db:prepare` invocation as 141000 (which adds the columns),
  # the Newsroom model's schema cache doesn't always pick up the new JSONB
  # column in time, and update! silently no-ops the editorial_focus assign.
  # Observed on staging 2026-04-28: 141001 ran (recorded in schema_migrations)
  # but editorial_focus stayed `{}`. Raw SQL bypasses the model entirely.

  GL_EDITORIAL_FOCUS = {
    "audience_description" => "Bay Area civic engagement readers; political, policy, and techno-optimism community",
    "include_topics" => [
      "Politics (local, state, national, international)",
      "Policy (taxes, housing, crime, regulation, trade)",
      "Capitalism, economics, markets",
      "History, political history, American history",
      "Political philosophy, justice, liberty",
      "Biographies/commentary on political and historical figures",
      "Media criticism",
      "Civic engagement, calls to action",
      "Techno-optimism, technological progress, innovation",
      "Abundance mindset, exponential improvement, civilizational progress",
      "AI progress, energy abundance, space exploration, nuclear power"
    ],
    "exclude_topics" => [
      "Personal/lifestyle content (food, travel, family photos)",
      "Mundane startup/VC content (fundraising, job posts, product launches with no broader angle)",
      "Simple retweets without meaningful commentary",
      "Minor replies or acknowledgments",
      "Pure jokes or memes without substance"
    ],
    "tone_notes" => "frustrated-but-constructive operator energy; civic engagement framing",
    "worthiness_threshold" => "BE PERMISSIVE. When in doubt, include it. Human editors filter later."
  }.freeze

  RA_EDITORIAL_FOCUS = {
    "audience_description" => "Founders, early-stage operators, and YC alumni",
    "include_topics" => [
      "Startup operations and craft",
      "Venture capital and fundraising mechanics with broader angle",
      "Tech industry analysis and platform shifts",
      "Founder advice and lessons learned",
      "Engineering culture, hiring, and team-building",
      "AI, infra, and developer tooling"
    ],
    "exclude_topics" => [
      "Local civic or political content (that is GL territory)",
      "Personal/lifestyle content"
    ],
    "tone_notes" => "founder-direct; specific examples; respect the reader's time",
    "worthiness_threshold" => "would a YC founder forward this to their cofounder"
  }.freeze

  def up
    garry_email = defined?(User::GARRY_TAN_EMAIL) ? User::GARRY_TAN_EMAIL : "garry@garryslist.org"
    garry_id = select_value(sanitize_sql_for_conditions(["SELECT id FROM users WHERE email_address = ? LIMIT 1", garry_email]))

    execute(sanitize_sql_for_conditions([
      "UPDATE newsrooms SET default_author_id = ?, editorial_focus = ?::jsonb WHERE slug = ?",
      garry_id, GL_EDITORIAL_FOCUS.to_json, "garrys-list"
    ]))

    execute(sanitize_sql_for_conditions([
      "UPDATE newsrooms SET editorial_focus = ?::jsonb WHERE slug = ?",
      RA_EDITORIAL_FOCUS.to_json, "root-access"
    ]))
  end

  def down
    execute("UPDATE newsrooms SET default_author_id = NULL, editorial_focus = '{}'::jsonb WHERE slug IN ('garrys-list', 'root-access')")
  end

  private

  def sanitize_sql_for_conditions(args)
    ActiveRecord::Base.sanitize_sql_for_conditions(args)
  end

  def select_value(sql)
    ActiveRecord::Base.connection.select_value(sql)
  end
end
