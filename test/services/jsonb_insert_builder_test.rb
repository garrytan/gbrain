require "test_helper"

class JsonbInsertBuilderTest < ActiveSupport::TestCase
  test "round-trips jsonb array/hash columns that AR.quote would mangle" do
    cand = Candidacy.create!(
      race: Race.create!(name: "JIB Race", jurisdiction: "JIBtown", election: Election.create!(name: "JIB 2026", date: Date.new(2099, 6, 1) + SecureRandom.random_number(30_000))),
      person: Person.create!(name: "JIB P", slug: "jib-#{SecureRandom.hex(3)}"),
      endorsements: [{ "org_id" => 7, "position" => "endorse" }],
      policy_positions: { "housing" => "pro" }
    )
    attrs = cand.attributes
    cand.delete

    sql = JsonbInsertBuilder.new(Candidacy, attrs, id: attrs["id"]).to_sql
    assert_match(/OVERRIDING SYSTEM VALUE/, sql)
    assert_match(/RETURNING/, sql)
    Candidacy.connection.exec_query(sql)

    restored = Candidacy.find(attrs["id"])
    assert_equal [{ "org_id" => 7, "position" => "endorse" }], restored.endorsements
    assert_equal({ "housing" => "pro" }, restored.policy_positions)
  end

  test "omits id and OVERRIDING when no id forced (fresh pk)" do
    org = Organization.create!(name: "JIB Org", slug: "jiborg-#{SecureRandom.hex(3)}")
    attrs = org.attributes
    sql = JsonbInsertBuilder.new(Organization, attrs, id: nil).to_sql
    refute_match(/OVERRIDING SYSTEM VALUE/, sql)
    refute_match(/"id"/, sql.split("VALUES").first)
  end
end
