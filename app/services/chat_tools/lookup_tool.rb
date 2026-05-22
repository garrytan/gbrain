module ChatTools
  # Single read tool the ChangeSet agent uses to find the IDs + current field
  # values it needs to build ops. Dispatches on `kind`; each formatter returns
  # only what the agent needs to write the next op (not a full record dump).
  class LookupTool < BaseTool
    KINDS = %w[Person Candidacy Organization Race Election].freeze

    def self.name = "lookup"

    def self.description
      "Look up existing Garry's List records to get their IDs and current " \
      "field values before proposing a change set. kind ∈ #{KINDS.join('|')}. " \
      "query is a name/slug substring (or numeric id)."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          kind: { type: "string", enum: KINDS },
          query: { type: "string", description: "name/slug substring, or numeric id" }
        },
        required: %w[kind query]
      }
    end

    def call(input)
      kind = input["kind"].to_s
      q = input["query"].to_s.strip
      return "Unknown kind. Use one of: #{KINDS.join(', ')}" unless KINDS.include?(kind)
      return "Provide a query." if q.blank?

      send("lookup_#{kind.underscore}", q)
    end

    private

    def by_id_or_name(scope, q, *name_cols)
      return scope.where(id: q.to_i) if q.match?(/\A\d+\z/)
      like = "%#{ActiveRecord::Base.sanitize_sql_like(q)}%"
      cond = name_cols.map { |c| "#{c} ILIKE ?" }.join(" OR ")
      scope.where(cond, *Array.new(name_cols.size, like))
    end

    def lookup_person(q)
      by_id_or_name(Person.all, q, "name", "slug").limit(10).map do |p|
        "Person ##{p.id} #{p.name} (slug=#{p.slug}) party=#{p.party} " \
        "bio=#{p.bio.to_s[0, 80].inspect} photo_url=#{p.photo_url.inspect}"
      end.presence&.join("\n") || "No Person matches #{q.inspect}"
    end

    def lookup_candidacy(q)
      scope = Candidacy.includes(:person, :race)
      scope = q.match?(/\A\d+\z/) ? scope.where(id: q.to_i) : scope.joins(:person).where("people.name ILIKE ?", "%#{ActiveRecord::Base.sanitize_sql_like(q)}%")
      scope.limit(10).map do |c|
        "Candidacy ##{c.id} person=#{c.person&.name}(##{c.person_id}) race=#{c.race&.name}(##{c.race_id}) " \
        "incumbent=#{c.is_incumbent} endorsements=#{Array(c.endorsements).size} " \
        "lock_version=#{c.lock_version}"
      end.presence&.join("\n") || "No Candidacy matches #{q.inspect}"
    end

    def lookup_organization(q)
      by_id_or_name(Organization.all, q, "name", "slug").limit(10).map do |o|
        "Organization ##{o.id} #{o.name} (slug=#{o.slug}) logo_url=#{o.logo_url.inspect} " \
        "website_url=#{o.website_url.inspect} bullets=#{Array(o.bullets).size} " \
        "lock_version=#{o.lock_version}"
      end.presence&.join("\n") || "No Organization matches #{q.inspect}"
    end

    def lookup_race(q)
      by_id_or_name(Race.all, q, "name", "slug").includes(:election).limit(10).map do |r|
        "Race ##{r.id} #{r.name} jurisdiction=#{r.jurisdiction.inspect} " \
        "election=#{r.election&.name}(##{r.election_id}) status=#{r.status} " \
        "lock_version=#{r.lock_version}"
      end.presence&.join("\n") || "No Race matches #{q.inspect}"
    end

    def lookup_election(q)
      by_id_or_name(Election.all, q, "name").limit(10).map do |e|
        "Election ##{e.id} #{e.name} date=#{e.try(:election_date) || e.try(:date)}"
      end.presence&.join("\n") || "No Election matches #{q.inspect}"
    end
  end
end
